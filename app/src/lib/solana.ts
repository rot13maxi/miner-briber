import { AnchorProvider, BN, Idl, Program } from "@coral-xyz/anchor";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import idlJson from "../idl/miner_briber.json";
import type { FetchedProofBundle } from "./mempool";
const IDL: Idl = idlJson as Idl;
export const DEFAULT_PROGRAM_ID = new PublicKey(IDL.address);

const TOKEN_PROGRAM_ID = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
);
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
);

export const CHUNK_SIZE = 512;
export const SINGLE_TX_PROOF_LIMIT = 750;

export interface OnChainConfig {
  admin: PublicKey;
  paused: boolean;
  bump: number;
}

export interface OnChainDifficultyTable {
  startEpoch: number;
  bits: number[];
}

export interface OnChainCampaign {
  pubkey: PublicKey;
  id: number;
  admin: PublicKey;
  mint: PublicKey;
  rewardAmount: bigint;
  startHeight: number;
  endHeight: number;
  bip9Bit: number;
  confirmations: number;
  maxClaims: number;
  claimedCount: number;
  vault: PublicKey;
  vaultBalance: bigint | null;
}

interface RawConfigAccount {
  admin: PublicKey;
  paused: boolean;
  bump: number;
}

interface RawTableAccount {
  startEpoch: BN;
  bits: number[];
}

interface RawCampaignAccount {
  id: BN;
  admin: PublicKey;
  mint: PublicKey;
  rewardAmount: BN;
  startHeight: number;
  endHeight: number;
  bip9Bit: number;
  confirmations: number;
  maxClaims: BN;
  claimedCount: BN;
}

interface ProgramAccountNamespace {
  config: { fetch(pk: PublicKey): Promise<RawConfigAccount> };
  difficultyTable: { fetch(pk: PublicKey): Promise<RawTableAccount> };
  campaign: {
    all(): Promise<Array<{ publicKey: PublicKey; account: RawCampaignAccount }>>;
  };
  claim: {
    fetchNullable(pk: PublicKey): Promise<unknown | null>;
  };
}

function makeReadonlyProgram(connection: Connection): Program {
  const dummyWallet: AnchorWallet = {
    publicKey: Keypair.generate().publicKey,
    signTransaction: async (tx) => tx,
    signAllTransactions: async (txs) => txs,
  };
  const provider = new AnchorProvider(connection, dummyWallet, {
    commitment: "confirmed",
  });
  return new Program(idlJson as Idl, provider);
}

function getAccounts(program: Program): ProgramAccountNamespace {
  // Anchor untyped IDL Program exposes account namespaces dynamically.
  return program.account as unknown as ProgramAccountNamespace;
}

export function deriveConfigPda(programId = DEFAULT_PROGRAM_ID): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("config")], programId)[0];
}

export function deriveTablePda(programId = DEFAULT_PROGRAM_ID): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("difficulty")],
    programId,
  )[0];
}

export function deriveClaimPda(
  campaign: PublicKey,
  height: number,
  programId = DEFAULT_PROGRAM_ID,
): PublicKey {
  const heightBuf = Buffer.alloc(4);
  heightBuf.writeUInt32LE(height, 0);
  return PublicKey.findProgramAddressSync(
    [Buffer.from("claim"), campaign.toBuffer(), heightBuf],
    programId,
  )[0];
}

export async function fetchProgramState(connection: Connection): Promise<{
  config: OnChainConfig | null;
  table: OnChainDifficultyTable | null;
  campaigns: OnChainCampaign[];
}> {
  const program = makeReadonlyProgram(connection);
  const accounts = getAccounts(program);
  const configPda = deriveConfigPda(program.programId);
  const tablePda = deriveTablePda(program.programId);

  let config: OnChainConfig | null = null;
  let table: OnChainDifficultyTable | null = null;
  let campaigns: OnChainCampaign[] = [];

  try {
    const raw = await accounts.config.fetch(configPda);
    config = { admin: raw.admin, paused: raw.paused, bump: raw.bump };
  } catch {
    config = null;
  }

  try {
    const raw = await accounts.difficultyTable.fetch(tablePda);
    table = {
      startEpoch: raw.startEpoch.toNumber(),
      bits: raw.bits,
    };
  } catch {
    table = null;
  }

  try {
    const all = await accounts.campaign.all();
    campaigns = await Promise.all(
      all.map(async ({ publicKey, account }) => {
        const vault = getAssociatedTokenAddressSync(
          account.mint,
          publicKey,
          true,
        );
        let vaultBalance: bigint | null = null;
        try {
          const bal = await connection.getTokenAccountBalance(vault);
          vaultBalance = BigInt(bal.value.amount);
        } catch {
          vaultBalance = null;
        }
        return {
          pubkey: publicKey,
          id: account.id.toNumber(),
          admin: account.admin,
          mint: account.mint,
          rewardAmount: BigInt(account.rewardAmount.toString()),
          startHeight: account.startHeight,
          endHeight: account.endHeight,
          bip9Bit: account.bip9Bit,
          confirmations: account.confirmations,
          maxClaims: account.maxClaims.toNumber(),
          claimedCount: account.claimedCount.toNumber(),
          vault,
          vaultBalance,
        };
      }),
    );
    campaigns.sort((a, b) => a.id - b.id);
  } catch {
    campaigns = [];
  }

  return { config, table, campaigns };
}

export async function isHeightClaimed(
  connection: Connection,
  campaign: PublicKey,
  height: number,
): Promise<boolean> {
  const claimPda = deriveClaimPda(campaign, height);
  const info = await connection.getAccountInfo(claimPda);
  return info !== null;
}

export interface ClaimExecutionStep {
  label: string;
  signature: string;
}

export async function submitClaimFlow(params: {
  connection: Connection;
  wallet: AnchorWallet;
  campaign: OnChainCampaign;
  bundle: FetchedProofBundle;
  payoutScript: Uint8Array;
  onStep?: (step: string) => void;
}): Promise<ClaimExecutionStep[]> {
  const { connection, wallet, campaign, bundle, payoutScript, onStep } = params;
  if (!bundle.coinbase.recipientPubkey) {
    throw new Error("Coinbase does not contain an MB\\x20 recipient commitment.");
  }

  const provider = new AnchorProvider(connection, wallet, {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const program = new Program(idlJson as Idl, provider);

  const configPda = deriveConfigPda(program.programId);
  const tablePda = deriveTablePda(program.programId);
  const nonce = Array.from(Keypair.generate().publicKey.toBytes());

  const [draftPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("draft"), campaign.pubkey.toBuffer(), Buffer.from(nonce)],
    program.programId,
  );
  const [bufferPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("buffer"), campaign.pubkey.toBuffer(), Buffer.from(nonce)],
    program.programId,
  );
  const claimPda = deriveClaimPda(campaign.pubkey, bundle.height, program.programId);

  const recipient = bundle.coinbase.recipientPubkey;
  const recipientAta = getAssociatedTokenAddressSync(
    campaign.mint,
    recipient,
    true,
  );

  const steps: ClaimExecutionStep[] = [];
  const totalProofBytes =
    bundle.coinbase.strippedTx.length + bundle.merklePath.length;
  const useChunked = totalProofBytes > SINGLE_TX_PROOF_LIMIT;

  if (useChunked) {
    onStep?.("1/4 Initializing ProofBuffer on-chain...");
    const initSig = await program.methods
      .initProofBuffer(
        nonce,
        bundle.height,
        recipient,
        Buffer.from(payoutScript),
        bundle.coinbase.strippedTx.length,
        bundle.merklePath.length,
      )
      .accounts({
        payer: wallet.publicKey,
        config: configPda,
        campaign: campaign.pubkey,
        buffer: bufferPda,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    steps.push({ label: "init_proof_buffer", signature: initSig });

    const cbChunks = Math.ceil(bundle.coinbase.strippedTx.length / CHUNK_SIZE);
    for (let i = 0; i < cbChunks; i++) {
      const offset = i * CHUNK_SIZE;
      const chunk = bundle.coinbase.strippedTx.slice(offset, offset + CHUNK_SIZE);
      onStep?.(`2/4 Uploading coinbase chunk ${i + 1}/${cbChunks}...`);
      const sig = await program.methods
        .appendProofChunk(nonce, false, offset, Buffer.from(chunk))
        .accounts({
          stager: wallet.publicKey,
          campaign: campaign.pubkey,
          buffer: bufferPda,
        })
        .rpc();
      steps.push({ label: `append_coinbase[${i + 1}/${cbChunks}]`, signature: sig });
    }

    const mkChunks = Math.ceil(bundle.merklePath.length / CHUNK_SIZE);
    for (let i = 0; i < mkChunks; i++) {
      const offset = i * CHUNK_SIZE;
      const chunk = bundle.merklePath.slice(offset, offset + CHUNK_SIZE);
      onStep?.(`2/4 Uploading Merkle chunk ${i + 1}/${mkChunks}...`);
      const sig = await program.methods
        .appendProofChunk(nonce, true, offset, Buffer.from(chunk))
        .accounts({
          stager: wallet.publicKey,
          campaign: campaign.pubkey,
          buffer: bufferPda,
        })
        .rpc();
      steps.push({ label: `append_merkle[${i + 1}/${mkChunks}]`, signature: sig });
    }

    onStep?.("3/4 Finalizing ProofBuffer into ClaimDraft...");
    const finSig = await program.methods
      .finalizeProofBuffer(nonce)
      .accounts({
        payer: wallet.publicKey,
        config: configPda,
        campaign: campaign.pubkey,
        buffer: bufferPda,
        draft: draftPda,
        systemProgram: SystemProgram.programId,
      })
      .preInstructions([
        ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ])
      .rpc();
    steps.push({ label: "finalize_proof_buffer", signature: finSig });
  } else {
    onStep?.("1/2 Staging coinbase + Merkle proof (single tx)...");
    const stageSig = await program.methods
      .stageClaim(
        nonce,
        bundle.height,
        recipient,
        Buffer.from(payoutScript),
        Buffer.from(bundle.coinbase.strippedTx),
        Buffer.from(bundle.merklePath),
      )
      .accounts({
        payer: wallet.publicKey,
        config: configPda,
        campaign: campaign.pubkey,
        draft: draftPda,
        systemProgram: SystemProgram.programId,
      })
      .preInstructions([
        ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ])
      .rpc();
    steps.push({ label: "stage_claim", signature: stageSig });
  }

  onStep?.(
    useChunked
      ? "4/4 Submitting header chain & claiming reward..."
      : "2/2 Submitting header chain & claiming reward...",
  );
  const claimSig = await program.methods
    .claim(bundle.height, Buffer.from(bundle.packedHeaders))
    .accounts({
      payer: wallet.publicKey,
      config: configPda,
      mint: campaign.mint,
      campaign: campaign.pubkey,
      table: tablePda,
      draft: draftPda,
      claim: claimPda,
      vault: campaign.vault,
      recipient,
      recipientAta,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      stager: wallet.publicKey,
    })
    .preInstructions([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    ])
    .rpc();
  steps.push({ label: "claim", signature: claimSig });

  return steps;
}
