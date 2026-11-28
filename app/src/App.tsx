import React, { useCallback, useEffect, useMemo, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import {
  ConnectionProvider,
  useAnchorWallet,
  useConnection,
  WalletProvider,
} from "@solana/wallet-adapter-react";
import {
  WalletModalProvider,
  WalletMultiButton,
} from "@solana/wallet-adapter-react-ui";
import {
  PhantomWalletAdapter,
  SolflareWalletAdapter,
} from "@solana/wallet-adapter-wallets";
import {
  MAX_COINBASE_LEN,
  MAX_MERKLE_DEPTH,
  versionSignalsBit,
} from "./lib/bitcoin";
import {
  fetchBlockProofFromMempool,
  FetchedProofBundle,
  fetchRecentBlocks,
  MempoolBlockSummary,
} from "./lib/mempool";
import { mineSyntheticRegtestBundle } from "./lib/regtest";
import {
  ClaimExecutionStep,
  DEFAULT_PROGRAM_ID,
  fetchProgramState,
  isHeightClaimed,
  OnChainCampaign,
  OnChainConfig,
  OnChainDifficultyTable,
  SINGLE_TX_PROOF_LIMIT,
  submitClaimFlow,
} from "./lib/solana";

const RPC_PRESETS = [
  { label: "Localnet (127.0.0.1:8899)", url: "http://127.0.0.1:8899" },
  { label: "Solana Devnet", url: "https://api.devnet.solana.com" },
  { label: "Solana Mainnet-Beta", url: "https://api.mainnet-beta.solana.com" },
];

const MEMPOOL_PRESETS = [
  { label: "Mainnet (mempool.space)", url: "https://mempool.space/api" },
  { label: "Signet (mempool.space)", url: "https://mempool.space/signet/api" },
  {
    label: "Testnet4 (mempool.space)",
    url: "https://mempool.space/testnet4/api",
  },
];

interface CheckItem {
  name: string;
  status: "ok" | "err" | "warn";
  detail: string;
}

function explorerUrl(sig: string, rpcUrl: string): string {
  if (rpcUrl.includes("devnet")) {
    return `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
  }
  if (rpcUrl.includes("127.0.0.1") || rpcUrl.includes("localhost")) {
    return `https://explorer.solana.com/tx/${sig}?cluster=custom&customUrl=${encodeURIComponent(rpcUrl)}`;
  }
  return `https://explorer.solana.com/tx/${sig}`;
}

function ClaimConsole({
  rpcUrl,
  onRpcChange,
}: {
  rpcUrl: string;
  onRpcChange: (url: string) => void;
}) {
  const { connection } = useConnection();
  const wallet = useAnchorWallet();

  const [mempoolUrl, setMempoolUrl] = useState(MEMPOOL_PRESETS[0].url);
  const [blockInput, setBlockInput] = useState("");
  const [recentBlocks, setRecentBlocks] = useState<MempoolBlockSummary[]>([]);
  const [confirmationsOverride, setConfirmationsOverride] = useState(6);

  const [config, setConfig] = useState<OnChainConfig | null>(null);
  const [table, setTable] = useState<OnChainDifficultyTable | null>(null);
  const [campaigns, setCampaigns] = useState<OnChainCampaign[]>([]);
  const [selectedCampaignId, setSelectedCampaignId] = useState<number | null>(
    null,
  );
  const [rpcError, setRpcError] = useState<string | null>(null);

  const [bundle, setBundle] = useState<FetchedProofBundle | null>(null);
  const [selectedOutputIdx, setSelectedOutputIdx] = useState<number>(0);
  const [alreadyClaimed, setAlreadyClaimed] = useState<boolean | null>(null);
  const [loadingMsg, setLoadingMsg] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const [regtestHeight, setRegtestHeight] = useState<number>(128);
  const [regtestRecipient, setRegtestRecipient] = useState<string>("");
  const [regtestScript, setRegtestScript] = useState<"P2WPKH" | "P2TR">("P2TR");

  const [submitting, setSubmitting] = useState(false);
  const [submitStep, setSubmitStep] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [txSteps, setTxSteps] = useState<ClaimExecutionStep[]>([]);

  const selectedCampaign = useMemo(
    () => campaigns.find((c) => c.id === selectedCampaignId) ?? campaigns[0] ?? null,
    [campaigns, selectedCampaignId],
  );

  const confirmations = selectedCampaign?.confirmations ?? confirmationsOverride;

  const refreshChain = useCallback(async () => {
    setRpcError(null);
    try {
      const state = await fetchProgramState(connection);
      setConfig(state.config);
      setTable(state.table);
      setCampaigns(state.campaigns);
      if (state.campaigns.length > 0 && selectedCampaignId === null) {
        setSelectedCampaignId(state.campaigns[0].id);
      }
    } catch (err) {
      setRpcError(err instanceof Error ? err.message : String(err));
    }
  }, [connection, selectedCampaignId]);

  useEffect(() => {
    void refreshChain();
  }, [refreshChain]);

  useEffect(() => {
    let cancelled = false;
    fetchRecentBlocks(mempoolUrl)
      .then((blocks) => {
        if (!cancelled) setRecentBlocks(blocks);
      })
      .catch(() => {
        if (!cancelled) setRecentBlocks([]);
      });
    return () => {
      cancelled = true;
    };
  }, [mempoolUrl]);

  useEffect(() => {
    if (!bundle || !selectedCampaign) {
      setAlreadyClaimed(null);
      return;
    }
    let cancelled = false;
    isHeightClaimed(connection, selectedCampaign.pubkey, bundle.height)
      .then((claimed) => {
        if (!cancelled) setAlreadyClaimed(claimed);
      })
      .catch(() => {
        if (!cancelled) setAlreadyClaimed(null);
      });
    return () => {
      cancelled = true;
    };
  }, [bundle, selectedCampaign, connection]);

  const handleFetchMempool = async (overrideInput?: string) => {
    const query = (overrideInput ?? blockInput).trim();
    if (!query) return;
    setFetchError(null);
    setSubmitError(null);
    setTxSteps([]);
    setLoadingMsg("Starting mempool.space fetch...");
    try {
      const fetched = await fetchBlockProofFromMempool(
        mempoolUrl,
        query,
        confirmations,
        setLoadingMsg,
      );
      setBundle(fetched);
      setSelectedOutputIdx(0);
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : String(err));
      setBundle(null);
    } finally {
      setLoadingMsg(null);
    }
  };

  const handleMineRegtest = async () => {
    setFetchError(null);
    setSubmitError(null);
    setTxSteps([]);
    setLoadingMsg("Mining synthetic regtest PoW chain in browser...");
    try {
      const recipientPk = regtestRecipient.trim()
        ? new PublicKey(regtestRecipient.trim())
        : wallet?.publicKey ??
          config?.admin ??
          new PublicKey("11111111111111111111111111111111");
      const mined = await mineSyntheticRegtestBundle({
        height: regtestHeight,
        recipient: recipientPk,
        bip9Bit: selectedCampaign?.bip9Bit ?? 2,
        confirmations,
        scriptType: regtestScript,
      });
      setBundle(mined);
      setBlockInput(mined.blockHash);
      setSelectedOutputIdx(0);
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMsg(null);
    }
  };

  const checks: CheckItem[] = useMemo(() => {
    if (!bundle) return [];
    const items: CheckItem[] = [];

    items.push({
      name: `PoW & ${bundle.headers.length}-header chain linkage`,
      status: bundle.allHeadersMeetPow && bundle.headersLinked ? "ok" : "err",
      detail: `Heights ${bundle.height}..${bundle.height + bundle.headers.length - 1}, nBits 0x${bundle.headers[0].bits.toString(16)}`,
    });

    items.push({
      name: "Coinbase index-0 Merkle inclusion",
      status:
        bundle.merkleMatchesHeader &&
        bundle.merkleDepth <= MAX_MERKLE_DEPTH &&
        bundle.coinbase.strippedTx.length <= MAX_COINBASE_LEN
          ? "ok"
          : "err",
      detail: `Stripped coinbase ${bundle.coinbase.strippedTx.length}B · Merkle depth ${bundle.merkleDepth} (${bundle.merklePath.length}B) · ${
        bundle.coinbase.strippedTx.length + bundle.merklePath.length >
        SINGLE_TX_PROOF_LIMIT
          ? "chunked ProofBuffer"
          : "single-tx stage_claim"
      }`,
    });

    items.push({
      name: "BIP34 coinbase height",
      status: bundle.coinbase.bip34Height === bundle.height ? "ok" : "err",
      detail: `Decoded ${bundle.coinbase.bip34Height} vs header height ${bundle.height}`,
    });

    items.push({
      name: "MB\\x20 Solana recipient commitment",
      status: bundle.coinbase.recipientPubkey ? "ok" : "err",
      detail: bundle.coinbase.recipientPubkey
        ? bundle.coinbase.recipientPubkey.toBase58()
        : `Not found in scriptSig ("${bundle.coinbase.scriptSigText.slice(0, 48)}")`,
    });

    items.push({
      name: "Eligible P2WPKH / P2TR payout output",
      status: bundle.coinbase.eligibleOutputs.length > 0 ? "ok" : "err",
      detail:
        bundle.coinbase.eligibleOutputs.length > 0
          ? `${bundle.coinbase.eligibleOutputs.length} output(s): ${bundle.coinbase.eligibleOutputs
              .map((o) => `${o.type} (${(Number(o.valueSats) / 1e8).toFixed(4)} BTC)`)
              .join(", ")}`
          : "No non-zero P2WPKH or P2TR output in coinbase",
    });

    if (selectedCampaign) {
      const bitOk = versionSignalsBit(
        bundle.headers[0].version,
        selectedCampaign.bip9Bit,
      );
      items.push({
        name: `BIP9 version bit ${selectedCampaign.bip9Bit}`,
        status: bitOk ? "ok" : "err",
        detail: `Header version 0x${(bundle.headers[0].version >>> 0).toString(16).padStart(8, "0")}`,
      });

      const inRange =
        bundle.height >= selectedCampaign.startHeight &&
        bundle.height <= selectedCampaign.endHeight;
      items.push({
        name: "Campaign height window & claim slot",
        status: inRange && alreadyClaimed === false ? "ok" : alreadyClaimed ? "err" : "warn",
        detail: alreadyClaimed
          ? `Height ${bundle.height} already claimed on Campaign #${selectedCampaign.id}`
          : `Range [${selectedCampaign.startHeight}, ${selectedCampaign.endHeight}] · ${selectedCampaign.claimedCount}/${selectedCampaign.maxClaims} claimed`,
      });

      if (table) {
        const epoch = Math.floor(bundle.height / 2016);
        const idx = epoch - table.startEpoch;
        const expected =
          idx >= 0 && idx < table.bits.length ? table.bits[idx] : 0;
        const match = expected !== 0 && expected === bundle.headers[0].bits;
        items.push({
          name: `DifficultyTable epoch ${epoch}`,
          status: match ? "ok" : "err",
          detail:
            expected === 0
              ? `Epoch ${epoch} unset in on-chain table (starts at ${table.startEpoch})`
              : `Table 0x${expected.toString(16)} vs header 0x${bundle.headers[0].bits.toString(16)}`,
        });
      }
    }

    return items;
  }, [bundle, selectedCampaign, table, alreadyClaimed]);

  const allChecksPass =
    checks.length > 0 && checks.every((c) => c.status === "ok");

  const handleSubmitClaim = async () => {
    if (!wallet || !selectedCampaign || !bundle) return;
    const output = bundle.coinbase.eligibleOutputs[selectedOutputIdx];
    if (!output) return;
    setSubmitting(true);
    setSubmitError(null);
    setTxSteps([]);
    try {
      const steps = await submitClaimFlow({
        connection,
        wallet,
        campaign: selectedCampaign,
        bundle,
        payoutScript: output.script,
        onStep: setSubmitStep,
      });
      setTxSteps(steps);
      setSubmitStep("Claim finalized & reward transferred.");
      await refreshChain();
      setAlreadyClaimed(true);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">MB</div>
          <div>
            <h1>MinerBriber</h1>
            <p>Trustless BIP9 Bitcoin block redemption on Solana</p>
          </div>
        </div>
        <div className="topbar-controls">
          <select
            aria-label="Solana RPC"
            value={rpcUrl}
            onChange={(e) => onRpcChange(e.target.value)}
            style={{ width: 220 }}
          >
            {RPC_PRESETS.map((p) => (
              <option key={p.url} value={p.url}>
                {p.label}
              </option>
            ))}
          </select>
          <WalletMultiButton />
        </div>
      </header>

      <div className="grid">
        {/* LEFT COLUMN: Block lookup & Campaign */}
        <div>
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">1. Fetch Bitcoin Block Proof</h2>
              <span className="badge accent">mempool.space</span>
            </div>

            <div className="row-2 field">
              <div>
                <label htmlFor="mempool-select">Bitcoin Network API</label>
                <select
                  id="mempool-select"
                  value={mempoolUrl}
                  onChange={(e) => setMempoolUrl(e.target.value)}
                >
                  {MEMPOOL_PRESETS.map((p) => (
                    <option key={p.url} value={p.url}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="confs-input">Confirmations</label>
                <input
                  id="confs-input"
                  type="number"
                  min={1}
                  max={6}
                  value={confirmations}
                  disabled={selectedCampaign !== null}
                  onChange={(e) =>
                    setConfirmationsOverride(
                      Math.max(1, Math.min(6, Number(e.target.value) || 1)),
                    )
                  }
                />
              </div>
            </div>

            <div className="field">
              <label htmlFor="block-input">Blockhash or Height</label>
              <div className="row">
                <input
                  id="block-input"
                  type="text"
                  placeholder="0000000000000000000... or height (e.g. 880000)"
                  value={blockInput}
                  onChange={(e) => setBlockInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleFetchMempool();
                  }}
                />
                <button
                  className="btn"
                  disabled={Boolean(loadingMsg) || !blockInput.trim()}
                  onClick={() => void handleFetchMempool()}
                >
                  Fetch Proof
                </button>
              </div>
            </div>

            {recentBlocks.length > 0 && (
              <div className="field">
                <label>Recent blocks (click to inspect)</label>
                <div className="recent-blocks">
                  {recentBlocks.slice(confirmations > 0 ? 0 : 0, 8).map((b, i) => (
                    <button
                      key={b.id}
                      type="button"
                      className="chip"
                      title={b.id}
                      onClick={() => {
                        setBlockInput(b.id);
                        void handleFetchMempool(b.id);
                      }}
                    >
                      #{b.height} {i < confirmations ? "(<6 conf)" : ""}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {loadingMsg && (
              <div className="status-banner info">{loadingMsg}</div>
            )}
            {fetchError && (
              <div className="status-banner err">{fetchError}</div>
            )}
          </section>

          <section className="card">
            <div className="card-header">
              <h2 className="card-title">2. On-Chain Campaign</h2>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void refreshChain()}
              >
                Refresh
              </button>
            </div>

            {rpcError && (
              <div className="status-banner err">RPC error: {rpcError}</div>
            )}

            {!config ? (
              <p className="muted">
                Program <code>{DEFAULT_PROGRAM_ID.toBase58()}</code> is not
                initialized on <code>{rpcUrl}</code>. Run{" "}
                <code>npm run localnet:up</code> for a local sandbox.
              </p>
            ) : (
              <>
                <div className="field">
                  <label htmlFor="campaign-select">Active Campaign</label>
                  <select
                    id="campaign-select"
                    value={selectedCampaign?.id ?? ""}
                    onChange={(e) =>
                      setSelectedCampaignId(Number(e.target.value))
                    }
                  >
                    {campaigns.map((c) => (
                      <option key={c.pubkey.toBase58()} value={c.id}>
                        Campaign #{c.id} — BIP9 bit {c.bip9Bit} · heights{" "}
                        {c.startHeight}..{c.endHeight}
                      </option>
                    ))}
                  </select>
                </div>

                {selectedCampaign && (
                  <div className="campaign-pills">
                    <div className="stat">
                      <div className="stat-label">Reward / Block</div>
                      <div className="stat-val">
                        {selectedCampaign.rewardAmount.toLocaleString()}
                      </div>
                    </div>
                    <div className="stat">
                      <div className="stat-label">Vault Balance</div>
                      <div className="stat-val">
                        {selectedCampaign.vaultBalance !== null
                          ? selectedCampaign.vaultBalance.toLocaleString()
                          : "—"}
                      </div>
                    </div>
                    <div className="stat">
                      <div className="stat-label">Claims</div>
                      <div className="stat-val">
                        {selectedCampaign.claimedCount} /{" "}
                        {selectedCampaign.maxClaims}
                      </div>
                    </div>
                    <div className="stat">
                      <div className="stat-label">Status</div>
                      <div className="stat-val">
                        {config.paused ? "PAUSED" : "LIVE"}
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}
          </section>

          <section className="card">
            <div className="card-header">
              <h2 className="card-title">Localnet Regtest Simulator</h2>
              <span className="badge warn">Dev / Test</span>
            </div>
            <p className="muted" style={{ marginTop: 0 }}>
              Mine a synthetic regtest block (<code>0x207fffff</code>) with an{" "}
              <code>MB\x20&lt;pubkey&gt;</code> coinbase commitment directly in
              your browser to test against <code>npm run localnet:up</code>.
            </p>
            <div className="row-2 field">
              <div>
                <label htmlFor="reg-height">Height</label>
                <input
                  id="reg-height"
                  type="number"
                  min={1}
                  value={regtestHeight}
                  onChange={(e) => setRegtestHeight(Number(e.target.value) || 1)}
                />
              </div>
              <div>
                <label htmlFor="reg-script">Payout Output</label>
                <select
                  id="reg-script"
                  value={regtestScript}
                  onChange={(e) =>
                    setRegtestScript(e.target.value as "P2WPKH" | "P2TR")
                  }
                >
                  <option value="P2TR">P2TR (Taproot)</option>
                  <option value="P2WPKH">P2WPKH (SegWit v0)</option>
                </select>
              </div>
            </div>
            <div className="field">
              <label htmlFor="reg-recipient">
                Recipient Pubkey (optional, defaults to wallet/admin)
              </label>
              <div className="row">
                <input
                  id="reg-recipient"
                  type="text"
                  placeholder="Solana base58 pubkey"
                  value={regtestRecipient}
                  onChange={(e) => setRegtestRecipient(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={Boolean(loadingMsg)}
                  onClick={() => void handleMineRegtest()}
                >
                  Mine Regtest Block
                </button>
              </div>
            </div>
          </section>
        </div>

        {/* RIGHT COLUMN: Pre-flight Verification & Claim */}
        <div>
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">3. Pre-flight Verification</h2>
              {bundle && (
                <span className={`badge ${allChecksPass ? "ok" : "warn"}`}>
                  {allChecksPass ? "READY TO CLAIM" : "INSPECTION"}
                </span>
              )}
            </div>

            {!bundle ? (
              <p className="muted">
                Enter a Bitcoin blockhash (or click a recent block / mine a
                regtest block) to fetch headers, strip the coinbase witness,
                build the index-0 Merkle path, and run local verification.
              </p>
            ) : (
              <>
                <dl className="kv" style={{ marginBottom: 16 }}>
                  <dt>Block Hash</dt>
                  <dd>{bundle.blockHash}</dd>
                  <dt>Height / Txs</dt>
                  <dd>
                    #{bundle.height.toLocaleString()} ({bundle.txCount.toLocaleString()}{" "}
                    txs)
                  </dd>
                  <dt>Coinbase Txid</dt>
                  <dd>{bundle.coinbase.displayTxid}</dd>
                  <dt>Proof Payload</dt>
                  <dd>
                    {bundle.coinbase.strippedTx.length}B coinbase +{" "}
                    {bundle.merklePath.length}B Merkle ({bundle.merkleDepth}{" "}
                    hashes) + {bundle.packedHeaders.length}B headers
                  </dd>
                </dl>

                <ul className="checks">
                  {checks.map((c) => (
                    <li key={c.name} className={`check-item ${c.status}`}>
                      <div>
                        <div className="check-name">{c.name}</div>
                        <div className="check-detail">{c.detail}</div>
                      </div>
                      <span className={`badge ${c.status}`}>
                        {c.status === "ok"
                          ? "PASS"
                          : c.status === "warn"
                            ? "WARN"
                            : "FAIL"}
                      </span>
                    </li>
                  ))}
                </ul>

                {bundle.coinbase.eligibleOutputs.length > 1 && (
                  <div className="field" style={{ marginTop: 14 }}>
                    <label htmlFor="output-select">
                      Payout Output to Prove
                    </label>
                    <select
                      id="output-select"
                      value={selectedOutputIdx}
                      onChange={(e) =>
                        setSelectedOutputIdx(Number(e.target.value))
                      }
                    >
                      {bundle.coinbase.eligibleOutputs.map((o, idx) => (
                        <option key={o.index} value={idx}>
                          vout #{o.index} · {o.type} ·{" "}
                          {(Number(o.valueSats) / 1e8).toFixed(8)} BTC
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div style={{ marginTop: 16 }}>
                  <button
                    type="button"
                    className="btn btn-solana"
                    disabled={
                      submitting ||
                      !wallet ||
                      !selectedCampaign ||
                      !allChecksPass
                    }
                    onClick={() => void handleSubmitClaim()}
                  >
                    {submitting
                      ? submitStep ?? "Submitting..."
                      : !wallet
                        ? "Connect Solana Wallet to Claim"
                        : !selectedCampaign
                          ? "No Active Campaign on Selected RPC"
                          : !allChecksPass
                            ? "Pre-flight Checks Must Pass Before Claiming"
                            : `Stage & Claim ${selectedCampaign.rewardAmount.toLocaleString()} Tokens`}
                  </button>
                </div>

                {submitStep && !submitError && (
                  <div className="status-banner ok">{submitStep}</div>
                )}
                {submitError && (
                  <div className="status-banner err">{submitError}</div>
                )}

                {txSteps.length > 0 && (
                  <ul className="tx-list">
                    {txSteps.map((s) => (
                      <li key={s.signature}>
                        <span>{s.label}</span>
                        <a
                          href={explorerUrl(s.signature, rpcUrl)}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {s.signature.slice(0, 16)}...
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

export function App() {
  const [rpcUrl, setRpcUrl] = useState(RPC_PRESETS[0].url);
  const wallets = useMemo(
    () => [new PhantomWalletAdapter(), new SolflareWalletAdapter()],
    [],
  );

  return (
    <ConnectionProvider endpoint={rpcUrl}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>
          <ClaimConsole rpcUrl={rpcUrl} onRpcChange={setRpcUrl} />
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
