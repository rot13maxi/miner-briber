import * as anchor from "@coral-xyz/anchor";
import {
  Program,
  BN,
  AnchorProvider,
  NodeWallet,
  AnchorError,
} from "@coral-xyz/anchor";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  ComputeBudgetProgram,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  createMint,
  getOrCreateAssociatedTokenAccount,
  getAssociatedTokenAddressSync,
  mintTo,
  getAccount,
} from "@solana/spl-token";
import { expect } from "chai";
import { readFileSync } from "fs";
import { join } from "path";
import {
  buildCoinbaseRaw,
  makeOversizedRegtestFixture,
  makeRegtestFixture,
  p2trScript,
  p2wpkhScript,
  RegtestFixture,
} from "./fixtures";

const idl: anchor.Idl = JSON.parse(
  readFileSync(
    join(__dirname, "..", "target", "idl", "miner_briber.json"),
    "utf8",
  ),
);

const BPF_LOADER_UPGRADEABLE_ID = new PublicKey(
  "BPFLoaderUpgradeab1e11111111111111111111111",
);

const BITS = 0x207fffff;
const REWARD = 1_000_000;
const FUNDING = 10_000_000;

async function expectAnchorError(
  promise: Promise<unknown>,
  expectedCode: string,
): Promise<void> {
  let err: unknown;
  try {
    await promise;
  } catch (caught) {
    err = caught;
  }
  expect(err, `expected error ${expectedCode} but succeeded`).to.not.be
    .undefined;

  if (err instanceof AnchorError) {
    expect(err.error.errorCode.code).to.equal(expectedCode);
    return;
  }

  const anyErr = err as {
    error?: { errorCode?: { code?: string } };
    logs?: string[];
    message?: string;
  };
  if (anyErr?.error?.errorCode?.code) {
    expect(anyErr.error.errorCode.code).to.equal(expectedCode);
    return;
  }

  const parsed = Array.isArray(anyErr?.logs)
    ? AnchorError.parse(anyErr.logs)
    : null;
  if (parsed) {
    expect(parsed.error.errorCode.code).to.equal(expectedCode);
    return;
  }

  const combined = `${anyErr?.message ?? ""}\n${(anyErr?.logs ?? []).join("\n")}`;
  expect(
    combined,
    `expected Anchor error ${expectedCode}, got: ${combined}`,
  ).to.include(expectedCode);
}

async function expectFailure(promise: Promise<unknown>): Promise<Error> {
  let err: unknown;
  try {
    await promise;
  } catch (caught) {
    err = caught;
  }
  expect(err, "expected transaction to fail but it succeeded").to.not.be
    .undefined;
  return err as Error;
}

describe("miner_briber", () => {
  const provider = AnchorProvider.env();
  anchor.setProvider(provider);
  const wallet = provider.wallet as NodeWallet;
  const payer = wallet.payer;
  const program = new Program(idl as anchor.Idl, provider);

  const [programDataPda] = PublicKey.findProgramAddressSync(
    [program.programId.toBuffer()],
    BPF_LOADER_UPGRADEABLE_ID,
  );
  const [configPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("config")],
    program.programId,
  );
  const [tablePda] = PublicKey.findProgramAddressSync(
    [Buffer.from("difficulty")],
    program.programId,
  );

  const deriveCampaignPda = (id: BN) =>
    PublicKey.findProgramAddressSync(
      [Buffer.from("campaign"), id.toArrayLike(Buffer, "le", 8)],
      program.programId,
    )[0];

  const deriveClaimPda = (campaign: PublicKey, height: number) =>
    PublicKey.findProgramAddressSync(
      [
        Buffer.from("claim"),
        campaign.toBuffer(),
        new BN(height).toArrayLike(Buffer, "le", 4),
      ],
      program.programId,
    )[0];

  const deriveBufferPda = (campaign: PublicKey, nonce: number[]) =>
    PublicKey.findProgramAddressSync(
      [Buffer.from("buffer"), campaign.toBuffer(), Buffer.from(nonce)],
      program.programId,
    )[0];

  const deriveDraftPda = (campaign: PublicKey, nonce: number[]) =>
    PublicKey.findProgramAddressSync(
      [Buffer.from("draft"), campaign.toBuffer(), Buffer.from(nonce)],
      program.programId,
    )[0];

  let nonceSeq = 1;
  const nextNonce = (): number[] => {
    const value = nonceSeq++;
    const buf = Buffer.alloc(32);
    buf.writeUInt32LE(value, 0);
    return Array.from(buf);
  };

  const campaignId = new BN(1);
  const campaignPda = deriveCampaignPda(campaignId);

  let mint: PublicKey;
  let adminAta: PublicKey;
  let fixture: RegtestFixture;

  const stageAndReturnDraft = async (
    campaign: PublicKey,
    f: RegtestFixture,
    opts: {
      payoutScript?: Buffer;
      coinbaseTx?: Buffer;
      merklePath?: Buffer;
      height?: number;
      recipient?: PublicKey;
      signer?: Keypair;
    } = {},
  ): Promise<PublicKey> => {
    const nonce = nextNonce();
    const [draft] = PublicKey.findProgramAddressSync(
      [Buffer.from("draft"), campaign.toBuffer(), Buffer.from(nonce)],
      program.programId,
    );
    const stager = opts.signer ?? payer;
    const builder = program.methods
      .stageClaim(
        nonce,
        opts.height ?? f.height,
        opts.recipient ?? f.recipient,
        opts.payoutScript ?? f.payoutScript,
        opts.coinbaseTx ?? f.coinbaseTx,
        opts.merklePath ?? f.merklePath,
      )
      .accounts({
        payer: stager.publicKey,
        config: configPda,
        campaign,
        draft,
        systemProgram: SystemProgram.programId,
      })
      .preInstructions([
        ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ]);
    if (opts.signer) {
      builder.signers([opts.signer]);
    }
    await builder.rpc();
    return draft;
  };

  const submitClaim = (
    campaign: PublicKey,
    draft: PublicKey,
    height: number,
    headers: Buffer,
    recipient: PublicKey = payer.publicKey,
    stager: PublicKey = payer.publicKey,
  ) =>
    program.methods
      .claim(height, headers)
      .accounts({
        payer: payer.publicKey,
        config: configPda,
        mint,
        campaign,
        table: tablePda,
        draft,
        claim: deriveClaimPda(campaign, height),
        vault: getAssociatedTokenAddressSync(mint, campaign, true),
        recipient,
        recipientAta: getAssociatedTokenAddressSync(mint, recipient),
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        associatedTokenProgram: anchor.utils.token.ASSOCIATED_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        stager,
      })
      .preInstructions([
        ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ])
      .rpc();

  const airdropSol = async (pubkey: PublicKey, sol = 2) => {
    const sig = await provider.connection.requestAirdrop(
      pubkey,
      sol * LAMPORTS_PER_SOL,
    );
    await provider.connection.confirmTransaction(sig, "confirmed");
  };

  before(async () => {
    const mintKeypair = Keypair.generate();
    mint = await createMint(
      provider.connection,
      payer,
      payer.publicKey,
      null,
      6,
      mintKeypair,
    );

    adminAta = (
      await getOrCreateAssociatedTokenAccount(
        provider.connection,
        payer,
        mint,
        payer.publicKey,
      )
    ).address;

    await mintTo(
      provider.connection,
      payer,
      mint,
      adminAta,
      payer,
      FUNDING * 3,
    );

    await program.methods
      .initializeConfig(payer.publicKey)
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        program: program.programId,
        programData: programDataPda,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    await program.methods
      .initializeDifficultyTable(new BN(0))
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        table: tablePda,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    await program.methods
      .setEpochBits(new BN(0), BITS)
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        table: tablePda,
      })
      .rpc();

    await program.methods
      .createCampaign(
        campaignId,
        new BN(REWARD),
        1,
        1_000,
        2,
        6,
        new BN(10),
      )
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        table: tablePda,
        mint,
        campaign: campaignPda,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const vault = getAssociatedTokenAddressSync(mint, campaignPda, true);

    await program.methods
      .fundCampaign(new BN(FUNDING))
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        mint,
        campaign: campaignPda,
        vault,
        adminAta,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        associatedTokenProgram: anchor.utils.token.ASSOCIATED_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
  });

  it("1. stages and claims a signaling block (P2WPKH + 6 confirmations)", async () => {
    const recipient = Keypair.generate().publicKey;
    const p2wpkhFixture = makeRegtestFixture(
      1,
      recipient,
      p2wpkhScript(Buffer.alloc(20, 0x11)),
      BITS,
      0x20000004,
      6,
    );
    fixture = p2wpkhFixture;

    const draft = await stageAndReturnDraft(campaignPda, p2wpkhFixture);
    await submitClaim(
      campaignPda,
      draft,
      p2wpkhFixture.height,
      p2wpkhFixture.headers,
      recipient,
    );

    const recipientAta = getAssociatedTokenAddressSync(mint, recipient);
    const account = await getAccount(provider.connection, recipientAta);
    expect(Number(account.amount)).to.equal(REWARD);

    const claim = await program.account.claim.fetch(
      deriveClaimPda(campaignPda, p2wpkhFixture.height),
    );
    expect(claim.height).to.equal(p2wpkhFixture.height);
    expect(claim.recipient.toBase58()).to.equal(recipient.toBase58());

    const draftInfo = await provider.connection.getAccountInfo(draft);
    expect(draftInfo).to.equal(null);
  });

  it("2. stages and claims a P2TR payout with 3-tx Merkle path and BIP34 height 128", async () => {
    const recipient = Keypair.generate().publicKey;
    const p2trFixture = makeRegtestFixture(
      128,
      recipient,
      p2trScript(Buffer.alloc(32, 0x33)),
      BITS,
      0x20000004,
      6,
      { extraTxCount: 2 },
    );
    expect(p2trFixture.merklePath.length).to.equal(64);

    const draft = await stageAndReturnDraft(campaignPda, p2trFixture);
    await submitClaim(
      campaignPda,
      draft,
      p2trFixture.height,
      p2trFixture.headers,
      recipient,
    );

    const recipientAta = getAssociatedTokenAddressSync(mint, recipient);
    const account = await getAccount(provider.connection, recipientAta);
    expect(Number(account.amount)).to.equal(REWARD);

    const claim = await program.account.claim.fetch(
      deriveClaimPda(campaignPda, 128),
    );
    expect(claim.height).to.equal(128);
    expect(claim.recipient.toBase58()).to.equal(recipient.toBase58());

    const draftInfo = await provider.connection.getAccountInfo(draft);
    expect(draftInfo).to.equal(null);
  });

  it("3. rejects a duplicate claim for the same height", async () => {
    const draft = await stageAndReturnDraft(campaignPda, fixture);

    await expectFailure(
      submitClaim(
        campaignPda,
        draft,
        fixture.height,
        fixture.headers,
        fixture.recipient,
      ),
    );
  });

  it("4. rejects a block without the signaling bit (InvalidVersion)", async () => {
    const clearFixture = makeRegtestFixture(
      2,
      payer.publicKey,
      p2wpkhScript(Buffer.alloc(20, 0x22)),
      BITS,
      0x20000000,
      6,
    );
    const draft = await stageAndReturnDraft(campaignPda, clearFixture);

    await expectAnchorError(
      submitClaim(
        campaignPda,
        draft,
        clearFixture.height,
        clearFixture.headers,
      ),
      "InvalidVersion",
    );
  });

  it("5. rejects a header with wrong nBits (WrongDifficulty)", async () => {
    const wrongBitsFixture = makeRegtestFixture(
      3,
      payer.publicKey,
      p2wpkhScript(Buffer.alloc(20, 0x23)),
      BITS,
      0x20000004,
      6,
      { overrideBitsAt: { index: 2, bits: 0x207ffffe } },
    );
    const draft = await stageAndReturnDraft(campaignPda, wrongBitsFixture);

    await expectAnchorError(
      submitClaim(
        campaignPda,
        draft,
        wrongBitsFixture.height,
        wrongBitsFixture.headers,
      ),
      "WrongDifficulty",
    );
  });

  it("6. rejects broken prev_block linkage (InvalidChain)", async () => {
    const brokenChainFixture = makeRegtestFixture(
      4,
      payer.publicKey,
      p2wpkhScript(Buffer.alloc(20, 0x24)),
      BITS,
      0x20000004,
      6,
      { breakPrevBlockAt: 3 },
    );
    const draft = await stageAndReturnDraft(campaignPda, brokenChainFixture);

    await expectAnchorError(
      submitClaim(
        campaignPda,
        draft,
        brokenChainFixture.height,
        brokenChainFixture.headers,
      ),
      "InvalidChain",
    );
  });

  it("7. rejects staging when payout script is absent from coinbase (PayoutNotFound)", async () => {
    const wrongPayoutFixture = makeRegtestFixture(
      5,
      payer.publicKey,
      p2wpkhScript(Buffer.alloc(20, 0x25)),
      BITS,
      0x20000004,
      6,
    );
    const otherScript = p2wpkhScript(Buffer.alloc(20, 0x99));

    await expectAnchorError(
      stageAndReturnDraft(campaignPda, wrongPayoutFixture, {
        payoutScript: otherScript,
      }),
      "PayoutNotFound",
    );
  });

  it("8. rejects missing recipient commitment and raw pubkey without MB\\x20 prefix (MissingRecipient)", async () => {
    const payoutScript = p2wpkhScript(Buffer.alloc(20, 0x26));
    const baseFixture = makeRegtestFixture(
      6,
      payer.publicKey,
      payoutScript,
      BITS,
      0x20000004,
      6,
    );

    const noCommitmentTx = buildCoinbaseRaw(
      6,
      Buffer.from("no-commitment-here"),
      payoutScript,
    );
    await expectAnchorError(
      stageAndReturnDraft(campaignPda, baseFixture, {
        coinbaseTx: noCommitmentTx,
      }),
      "MissingRecipient",
    );

    const rawPubkeyTx = buildCoinbaseRaw(
      6,
      payer.publicKey.toBuffer(),
      payoutScript,
    );
    await expectAnchorError(
      stageAndReturnDraft(campaignPda, baseFixture, {
        coinbaseTx: rawPubkeyTx,
      }),
      "MissingRecipient",
    );

    const legacyPrefixTx = buildCoinbaseRaw(
      6,
      Buffer.concat([Buffer.from([0x20]), payer.publicKey.toBuffer()]),
      payoutScript,
    );
    await expectAnchorError(
      stageAndReturnDraft(campaignPda, baseFixture, {
        coinbaseTx: legacyPrefixTx,
      }),
      "MissingRecipient",
    );
  });

  it("9. rejects BIP34 height mismatch (HeightMismatch)", async () => {
    const mismatchFixture = makeRegtestFixture(
      7,
      payer.publicKey,
      p2wpkhScript(Buffer.alloc(20, 0x27)),
      BITS,
      0x20000004,
      6,
      { overrideCoinbaseHeight: 8 },
    );

    await expectAnchorError(
      stageAndReturnDraft(campaignPda, mismatchFixture),
      "HeightMismatch",
    );
  });

  it("10. rejects Merkle root mismatch (InvalidMerkleProof)", async () => {
    const badMerkleFixture = makeRegtestFixture(
      9,
      payer.publicKey,
      p2wpkhScript(Buffer.alloc(20, 0x29)),
      BITS,
      0x20000004,
      6,
      { overrideMerkleRoot: Buffer.alloc(32, 0xef) },
    );
    const draft = await stageAndReturnDraft(campaignPda, badMerkleFixture);

    await expectAnchorError(
      submitClaim(
        campaignPda,
        draft,
        badMerkleFixture.height,
        badMerkleFixture.headers,
      ),
      "InvalidMerkleProof",
    );
  });

  it("11. blocks stage_claim and claim while paused (Paused) and restores on unpause", async () => {
    const recipient = Keypair.generate().publicKey;
    const pausedFixture = makeRegtestFixture(
      10,
      recipient,
      p2wpkhScript(Buffer.alloc(20, 0x2a)),
      BITS,
      0x20000004,
      6,
    );
    const draft = await stageAndReturnDraft(campaignPda, pausedFixture);

    await program.methods
      .setPaused(true)
      .accounts({
        admin: payer.publicKey,
        config: configPda,
      })
      .rpc();

    await expectAnchorError(
      stageAndReturnDraft(campaignPda, pausedFixture),
      "Paused",
    );
    await expectAnchorError(
      submitClaim(
        campaignPda,
        draft,
        pausedFixture.height,
        pausedFixture.headers,
        recipient,
      ),
      "Paused",
    );

    await program.methods
      .setPaused(false)
      .accounts({
        admin: payer.publicKey,
        config: configPda,
      })
      .rpc();

    await submitClaim(
      campaignPda,
      draft,
      pausedFixture.height,
      pausedFixture.headers,
      recipient,
    );
    const claim = await program.account.claim.fetch(
      deriveClaimPda(campaignPda, pausedFixture.height),
    );
    expect(claim.height).to.equal(pausedFixture.height);
  });

  it("12. close_draft rejects non-stager before expiry (DraftNotExpired) and lets stager close immediately", async () => {
    const stager = Keypair.generate();
    const outsider = Keypair.generate();
    await airdropSol(stager.publicKey);
    await airdropSol(outsider.publicKey);

    const closeFixture = makeRegtestFixture(
      11,
      stager.publicKey,
      p2wpkhScript(Buffer.alloc(20, 0x2b)),
      BITS,
      0x20000004,
      6,
    );
    const draft = await stageAndReturnDraft(campaignPda, closeFixture, {
      signer: stager,
    });

    await expectAnchorError(
      program.methods
        .closeDraft()
        .accounts({
          closer: outsider.publicKey,
          draft,
          stager: stager.publicKey,
        })
        .signers([outsider])
        .rpc(),
      "DraftNotExpired",
    );

    await program.methods
      .closeDraft()
      .accounts({
        closer: stager.publicKey,
        draft,
        stager: stager.publicKey,
      })
      .signers([stager])
      .rpc();

    const draftInfo = await provider.connection.getAccountInfo(draft);
    expect(draftInfo).to.equal(null);
  });

  it("13. create_campaign rejects end_height + confirmations past 64-epoch table window (EpochOutOfRange)", async () => {
    const badCampaignId = new BN(100);
    const badCampaignPda = deriveCampaignPda(badCampaignId);
    // 64 * 2016 = 129024 is epoch 64 (out of range for start_epoch 0).
    // end_height = 129020 is in epoch 63, but end_height + 6 = 129026 crosses into epoch 64.
    await expectAnchorError(
      program.methods
        .createCampaign(
          badCampaignId,
          new BN(REWARD),
          129_000,
          129_020,
          2,
          6,
          new BN(1),
        )
        .accounts({
          admin: payer.publicKey,
          config: configPda,
          table: tablePda,
          mint,
          campaign: badCampaignPda,
          systemProgram: SystemProgram.programId,
        })
        .rpc(),
      "EpochOutOfRange",
    );
  });

  it("14. enforces max_claims cap on stage_claim (CampaignFull)", async () => {
    const capCampaignId = new BN(2);
    const capCampaignPda = deriveCampaignPda(capCampaignId);
    const capVault = getAssociatedTokenAddressSync(mint, capCampaignPda, true);

    await program.methods
      .createCampaign(
        capCampaignId,
        new BN(REWARD),
        1,
        1_000,
        2,
        1,
        new BN(1),
      )
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        table: tablePda,
        mint,
        campaign: capCampaignPda,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    await program.methods
      .fundCampaign(new BN(REWARD * 2))
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        mint,
        campaign: capCampaignPda,
        vault: capVault,
        adminAta,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        associatedTokenProgram: anchor.utils.token.ASSOCIATED_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const recipient = Keypair.generate().publicKey;
    const firstFixture = makeRegtestFixture(
      20,
      recipient,
      p2wpkhScript(Buffer.alloc(20, 0x31)),
      BITS,
      0x20000004,
      1,
    );
    const draft = await stageAndReturnDraft(capCampaignPda, firstFixture);
    await submitClaim(
      capCampaignPda,
      draft,
      firstFixture.height,
      firstFixture.headers,
      recipient,
    );

    const secondFixture = makeRegtestFixture(
      21,
      recipient,
      p2wpkhScript(Buffer.alloc(20, 0x32)),
      BITS,
      0x20000004,
      1,
    );
    await expectAnchorError(
      stageAndReturnDraft(capCampaignPda, secondFixture),
      "CampaignFull",
    );
  });

  it("15. rejects claim when campaign vault has insufficient balance", async () => {
    const underfundedId = new BN(3);
    const underfundedPda = deriveCampaignPda(underfundedId);
    const underfundedVault = getAssociatedTokenAddressSync(
      mint,
      underfundedPda,
      true,
    );

    await program.methods
      .createCampaign(
        underfundedId,
        new BN(REWARD),
        1,
        1_000,
        2,
        1,
        new BN(5),
      )
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        table: tablePda,
        mint,
        campaign: underfundedPda,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    await program.methods
      .fundCampaign(new BN(REWARD - 1))
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        mint,
        campaign: underfundedPda,
        vault: underfundedVault,
        adminAta,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        associatedTokenProgram: anchor.utils.token.ASSOCIATED_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const recipient = Keypair.generate().publicKey;
    const lowBalanceFixture = makeRegtestFixture(
      30,
      recipient,
      p2wpkhScript(Buffer.alloc(20, 0x35)),
      BITS,
      0x20000004,
      1,
    );
    const draft = await stageAndReturnDraft(underfundedPda, lowBalanceFixture);

    await expectFailure(
      submitClaim(
        underfundedPda,
        draft,
        lowBalanceFixture.height,
        lowBalanceFixture.headers,
        recipient,
      ),
    );
  });

  it("16. withdraw_campaign and close_campaign reject non-empty vault (VaultNotEmpty) then close cleanly", async () => {
    const closableId = new BN(4);
    const closablePda = deriveCampaignPda(closableId);
    const closableVault = getAssociatedTokenAddressSync(
      mint,
      closablePda,
      true,
    );
    const deposit = REWARD * 2;

    await program.methods
      .createCampaign(
        closableId,
        new BN(REWARD),
        1,
        1_000,
        2,
        1,
        new BN(2),
      )
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        table: tablePda,
        mint,
        campaign: closablePda,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    await program.methods
      .fundCampaign(new BN(deposit))
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        mint,
        campaign: closablePda,
        vault: closableVault,
        adminAta,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        associatedTokenProgram: anchor.utils.token.ASSOCIATED_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    await expectAnchorError(
      program.methods
        .closeCampaign()
        .accounts({
          admin: payer.publicKey,
          config: configPda,
          mint,
          campaign: closablePda,
          vault: closableVault,
          tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        })
        .rpc(),
      "VaultNotEmpty",
    );

    const beforeAdminBalance = Number(
      (await getAccount(provider.connection, adminAta)).amount,
    );

    await program.methods
      .withdrawCampaign(new BN(deposit))
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        mint,
        campaign: closablePda,
        vault: closableVault,
        adminAta,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
      })
      .rpc();

    const afterAdminBalance = Number(
      (await getAccount(provider.connection, adminAta)).amount,
    );
    expect(afterAdminBalance - beforeAdminBalance).to.equal(deposit);

    await program.methods
      .closeCampaign()
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        mint,
        campaign: closablePda,
        vault: closableVault,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
      })
      .rpc();

    const vaultInfo = await provider.connection.getAccountInfo(closableVault);
    const campaignInfo = await provider.connection.getAccountInfo(closablePda);
    expect(vaultInfo).to.equal(null);
    expect(campaignInfo).to.equal(null);
  });

  it("17. update_admin rotates admin, rejects old admin, allows new admin, and rotates back", async () => {
    const newAdmin = Keypair.generate();
    await airdropSol(newAdmin.publicKey);

    await expectAnchorError(
      program.methods
        .updateAdmin(PublicKey.default)
        .accounts({
          admin: payer.publicKey,
          config: configPda,
        })
        .rpc(),
      "Unauthorized",
    );

    await program.methods
      .updateAdmin(newAdmin.publicKey)
      .accounts({
        admin: payer.publicKey,
        config: configPda,
      })
      .rpc();

    const rotatedConfig = await program.account.config.fetch(configPda);
    expect(rotatedConfig.admin.toBase58()).to.equal(
      newAdmin.publicKey.toBase58(),
    );

    await expectAnchorError(
      program.methods
        .setPaused(true)
        .accounts({
          admin: payer.publicKey,
          config: configPda,
        })
        .rpc(),
      "ConstraintHasOne",
    );

    const newAdminAta = (
      await getOrCreateAssociatedTokenAccount(
        provider.connection,
        payer,
        mint,
        newAdmin.publicKey,
      )
    ).address;

    await program.methods
      .withdrawCampaign(new BN(REWARD))
      .accounts({
        admin: newAdmin.publicKey,
        config: configPda,
        mint,
        campaign: campaignPda,
        vault: getAssociatedTokenAddressSync(mint, campaignPda, true),
        adminAta: newAdminAta,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
      })
      .signers([newAdmin])
      .rpc();

    const newAdminBalance = Number(
      (await getAccount(provider.connection, newAdminAta)).amount,
    );
    expect(newAdminBalance).to.equal(REWARD);

    await program.methods
      .updateAdmin(payer.publicKey)
      .accounts({
        admin: newAdmin.publicKey,
        config: configPda,
      })
      .signers([newAdmin])
      .rpc();

    const restoredConfig = await program.account.config.fetch(configPda);
    expect(restoredConfig.admin.toBase58()).to.equal(
      payer.publicKey.toBase58(),
    );
  });

  it("18. stages and claims an oversized proof via chunked ProofBuffer upload", async () => {
    const recipient = Keypair.generate().publicKey;
    const oversizedFixture = makeOversizedRegtestFixture(
      200,
      recipient,
      p2trScript(Buffer.alloc(32, 0x77)),
      BITS,
      0x20000004,
      6,
      20,
    );
    expect(oversizedFixture.coinbaseTx.length).to.be.greaterThan(500);
    expect(oversizedFixture.merklePath.length).to.equal(640);
    expect(
      oversizedFixture.coinbaseTx.length + oversizedFixture.merklePath.length,
    ).to.be.greaterThan(1232);

    const nonce = nextNonce();
    const bufferPda = deriveBufferPda(campaignPda, nonce);
    const draftPda = deriveDraftPda(campaignPda, nonce);

    await program.methods
      .initProofBuffer(
        nonce,
        oversizedFixture.height,
        recipient,
        oversizedFixture.payoutScript,
        oversizedFixture.coinbaseTx.length,
        oversizedFixture.merklePath.length,
      )
      .accounts({
        payer: payer.publicKey,
        config: configPda,
        campaign: campaignPda,
        buffer: bufferPda,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const chunkSize = 512;
    for (
      let offset = 0;
      offset < oversizedFixture.coinbaseTx.length;
      offset += chunkSize
    ) {
      const chunk = Buffer.from(
        oversizedFixture.coinbaseTx.subarray(offset, offset + chunkSize),
      );
      await program.methods
        .appendProofChunk(nonce, false, offset, chunk)
        .accounts({
          stager: payer.publicKey,
          campaign: campaignPda,
          buffer: bufferPda,
        })
        .rpc();
    }

    for (
      let offset = 0;
      offset < oversizedFixture.merklePath.length;
      offset += chunkSize
    ) {
      const chunk = Buffer.from(
        oversizedFixture.merklePath.subarray(offset, offset + chunkSize),
      );
      await program.methods
        .appendProofChunk(nonce, true, offset, chunk)
        .accounts({
          stager: payer.publicKey,
          campaign: campaignPda,
          buffer: bufferPda,
        })
        .rpc();
    }

    await program.methods
      .finalizeProofBuffer(nonce)
      .accounts({
        payer: payer.publicKey,
        config: configPda,
        campaign: campaignPda,
        buffer: bufferPda,
        draft: draftPda,
        systemProgram: SystemProgram.programId,
      })
      .preInstructions([
        ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
      ])
      .rpc();

    const bufferInfo = await provider.connection.getAccountInfo(bufferPda);
    expect(bufferInfo).to.equal(null);

    const draftAccount = await program.account.claimDraft.fetch(draftPda);
    expect(draftAccount.finalized).to.equal(true);
    expect(draftAccount.height).to.equal(oversizedFixture.height);
    expect(draftAccount.recipient.toBase58()).to.equal(recipient.toBase58());

    await submitClaim(
      campaignPda,
      draftPda,
      oversizedFixture.height,
      oversizedFixture.headers,
      recipient,
    );

    const recipientAta = getAssociatedTokenAddressSync(mint, recipient);
    const account = await getAccount(provider.connection, recipientAta);
    expect(Number(account.amount)).to.equal(REWARD);

    const claim = await program.account.claim.fetch(
      deriveClaimPda(campaignPda, oversizedFixture.height),
    );
    expect(claim.height).to.equal(oversizedFixture.height);
    expect(claim.recipient.toBase58()).to.equal(recipient.toBase58());

    const closedDraftInfo = await provider.connection.getAccountInfo(draftPda);
    expect(closedDraftInfo).to.equal(null);
  });

  it("19. enforces chunk ordering, completeness, and close_proof_buffer permissions", async () => {
    const stager = Keypair.generate();
    const outsider = Keypair.generate();
    await airdropSol(stager.publicKey);
    await airdropSol(outsider.publicKey);

    const oversizedFixture = makeOversizedRegtestFixture(
      201,
      stager.publicKey,
      p2wpkhScript(Buffer.alloc(20, 0x88)),
      BITS,
      0x20000004,
      6,
      20,
    );
    const nonce = nextNonce();
    const bufferPda = deriveBufferPda(campaignPda, nonce);
    const draftPda = deriveDraftPda(campaignPda, nonce);

    await program.methods
      .initProofBuffer(
        nonce,
        oversizedFixture.height,
        stager.publicKey,
        oversizedFixture.payoutScript,
        oversizedFixture.coinbaseTx.length,
        oversizedFixture.merklePath.length,
      )
      .accounts({
        payer: stager.publicKey,
        config: configPda,
        campaign: campaignPda,
        buffer: bufferPda,
        systemProgram: SystemProgram.programId,
      })
      .signers([stager])
      .rpc();

    // Out-of-order offset must fail with InvalidBufferChunk
    await expectAnchorError(
      program.methods
        .appendProofChunk(
          nonce,
          false,
          10,
          Buffer.from(oversizedFixture.coinbaseTx.subarray(10, 100)),
        )
        .accounts({
          stager: stager.publicKey,
          campaign: campaignPda,
          buffer: bufferPda,
        })
        .signers([stager])
        .rpc(),
      "InvalidBufferChunk",
    );

    // Upload only a partial coinbase chunk
    await program.methods
      .appendProofChunk(
        nonce,
        false,
        0,
        Buffer.from(oversizedFixture.coinbaseTx.subarray(0, 100)),
      )
      .accounts({
        stager: stager.publicKey,
        campaign: campaignPda,
        buffer: bufferPda,
      })
      .signers([stager])
      .rpc();

    // Finalizing before all bytes are uploaded must fail with BufferIncomplete
    await expectAnchorError(
      program.methods
        .finalizeProofBuffer(nonce)
        .accounts({
          payer: stager.publicKey,
          config: configPda,
          campaign: campaignPda,
          buffer: bufferPda,
          draft: draftPda,
          systemProgram: SystemProgram.programId,
        })
        .signers([stager])
        .rpc(),
      "BufferIncomplete",
    );

    // Non-stager cannot close an unexpired buffer
    await expectAnchorError(
      program.methods
        .closeProofBuffer(nonce)
        .accounts({
          closer: outsider.publicKey,
          campaign: campaignPda,
          buffer: bufferPda,
          stager: stager.publicKey,
        })
        .signers([outsider])
        .rpc(),
      "DraftNotExpired",
    );

    // Stager can close an abandoned buffer immediately and reclaim rent
    const beforeLamports = await provider.connection.getBalance(
      stager.publicKey,
    );
    await program.methods
      .closeProofBuffer(nonce)
      .accounts({
        closer: stager.publicKey,
        campaign: campaignPda,
        buffer: bufferPda,
        stager: stager.publicKey,
      })
      .signers([stager])
      .rpc();

    const bufferInfo = await provider.connection.getAccountInfo(bufferPda);
    expect(bufferInfo).to.equal(null);

    const afterLamports = await provider.connection.getBalance(
      stager.publicKey,
    );
    expect(afterLamports).to.be.greaterThan(beforeLamports);
  });
});
