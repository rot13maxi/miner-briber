import * as anchor from "@coral-xyz/anchor";
import { AnchorProvider, BN, Program, Wallet } from "@coral-xyz/anchor";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import {
  createMint,
  getAccount,
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from "@solana/spl-token";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import {
  makeRegtestFixture,
  p2trScript,
  p2wpkhScript,
} from "../tests/fixtures";

const BPF_LOADER_UPGRADEABLE_ID = new PublicKey(
  "BPFLoaderUpgradeab1e11111111111111111111111",
);
const REGTEST_BITS = 0x207fffff;
const STATE_PATH = join(__dirname, "..", ".localnet", "state.json");

interface LocalnetState {
  rpcUrl: string;
  programId: string;
  admin: string;
  mint: string;
  configPda: string;
  tablePda: string;
  campaignId: number;
  campaignPda: string;
  vault: string;
  bip9Bit: number;
  confirmations: number;
  rewardAmount: number;
  startHeight: number;
  endHeight: number;
  bits: number;
}

interface DifficultyTableAccount {
  bits: number[];
}

interface ConfigAccount {
  admin: PublicKey;
  paused: boolean;
}

interface CampaignAccount {
  id: BN;
  startHeight: number;
  endHeight: number;
  bip9Bit: number;
  confirmations: number;
  claimedCount: BN;
  maxClaims: BN;
  rewardAmount: BN;
}

interface MinerBriberAccounts {
  difficultyTable: { fetch(pk: PublicKey): Promise<DifficultyTableAccount> };
  config: { fetch(pk: PublicKey): Promise<ConfigAccount> };
  campaign: { fetch(pk: PublicKey): Promise<CampaignAccount> };
}

function getAccounts(program: Program): MinerBriberAccounts {
  // Anchor's untyped IDL Program exposes account namespaces dynamically at runtime.
  return program.account as unknown as MinerBriberAccounts;
}

function loadKeypair(path: string): Keypair {
  const expanded = path.startsWith("~")
    ? join(homedir(), path.slice(1))
    : path;
  const secret = JSON.parse(readFileSync(expanded, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

function loadIdl(): anchor.Idl {
  const idlPath = join(__dirname, "..", "target", "idl", "miner_briber.json");
  if (!existsSync(idlPath)) {
    throw new Error(`Missing ${idlPath}. Run \`anchor build\` first.`);
  }
  return JSON.parse(readFileSync(idlPath, "utf8")) as anchor.Idl;
}

function makeProvider(rpcUrl: string, payer: Keypair): AnchorProvider {
  const connection = new Connection(rpcUrl, "confirmed");
  const wallet = new Wallet(payer);
  return new AnchorProvider(connection, wallet, {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
}

function parseFlags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        out[key] = next;
        i++;
      } else {
        out[key] = "true";
      }
    }
  }
  return out;
}

async function ensureAirdrop(
  connection: Connection,
  pubkey: PublicKey,
  minSol = 2,
): Promise<void> {
  const balance = await connection.getBalance(pubkey);
  if (balance >= minSol * LAMPORTS_PER_SOL) return;
  const sig = await connection.requestAirdrop(pubkey, 5 * LAMPORTS_PER_SOL);
  await connection.confirmTransaction(sig, "confirmed");
}

function derivePdas(programId: PublicKey, campaignId: number) {
  const [configPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("config")],
    programId,
  );
  const [tablePda] = PublicKey.findProgramAddressSync(
    [Buffer.from("difficulty")],
    programId,
  );
  const [campaignPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("campaign"), new BN(campaignId).toArrayLike(Buffer, "le", 8)],
    programId,
  );
  const [programDataPda] = PublicKey.findProgramAddressSync(
    [programId.toBuffer()],
    BPF_LOADER_UPGRADEABLE_ID,
  );
  return { configPda, tablePda, campaignPda, programDataPda };
}

async function cmdBootstrap(flags: Record<string, string>): Promise<void> {
  const rpcUrl =
    flags.rpc ?? process.env.ANCHOR_PROVIDER_URL ?? "http://127.0.0.1:8899";
  const walletPath =
    flags.wallet ?? process.env.ANCHOR_WALLET ?? "~/.config/solana/id.json";
  const campaignId = Number(flags["campaign-id"] ?? 1);
  const rewardAmount = Number(flags.reward ?? 1_000_000);
  const funding = Number(flags.funding ?? 50_000_000);
  const startHeight = Number(flags["start-height"] ?? 1);
  const endHeight = Number(flags["end-height"] ?? 2_000);
  const bip9Bit = Number(flags.bit ?? 2);
  const confirmations = Number(flags.confirmations ?? 6);
  const maxClaims = Number(flags["max-claims"] ?? 50);

  const payer = loadKeypair(walletPath);
  const provider = makeProvider(rpcUrl, payer);
  const idl = loadIdl();
  const program = new Program(idl, provider);
  const accounts = getAccounts(program);
  const { configPda, tablePda, campaignPda, programDataPda } = derivePdas(
    program.programId,
    campaignId,
  );

  await ensureAirdrop(provider.connection, payer.publicKey);

  // 1. Initialize config if absent
  const configInfo = await provider.connection.getAccountInfo(configPda);
  if (!configInfo) {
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
    console.log("initialized config:", configPda.toBase58());
  } else {
    console.log("config already exists:", configPda.toBase58());
  }

  // 2. Initialize difficulty table if absent
  const tableInfo = await provider.connection.getAccountInfo(tablePda);
  if (!tableInfo) {
    await program.methods
      .initializeDifficultyTable(new BN(0))
      .accounts({
        admin: payer.publicKey,
        config: configPda,
        table: tablePda,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    console.log("initialized difficulty table:", tablePda.toBase58());
  } else {
    console.log("difficulty table already exists:", tablePda.toBase58());
  }

  // 3. Populate epoch 0 and epoch 1 with regtest bits if unset
  const tableAccount = await accounts.difficultyTable.fetch(tablePda);
  for (const epoch of [0, 1]) {
    if (tableAccount.bits[epoch] === 0) {
      await program.methods
        .setEpochBits(new BN(epoch), REGTEST_BITS)
        .accounts({
          admin: payer.publicKey,
          config: configPda,
          table: tablePda,
        })
        .rpc();
      console.log(`set epoch ${epoch} bits = 0x${REGTEST_BITS.toString(16)}`);
    }
  }

  // 4. Create SPL mint + fund admin ATA
  const mintKeypair = Keypair.generate();
  const mint = await createMint(
    provider.connection,
    payer,
    payer.publicKey,
    null,
    6,
    mintKeypair,
  );
  const adminAta = (
    await getOrCreateAssociatedTokenAccount(
      provider.connection,
      payer,
      mint,
      payer.publicKey,
    )
  ).address;
  await mintTo(provider.connection, payer, mint, adminAta, payer, funding);

  // 5. Create + fund campaign
  const vault = getAssociatedTokenAddressSync(mint, campaignPda, true);
  await program.methods
    .createCampaign(
      new BN(campaignId),
      new BN(rewardAmount),
      startHeight,
      endHeight,
      bip9Bit,
      confirmations,
      new BN(maxClaims),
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

  await program.methods
    .fundCampaign(new BN(funding))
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

  const state: LocalnetState = {
    rpcUrl,
    programId: program.programId.toBase58(),
    admin: payer.publicKey.toBase58(),
    mint: mint.toBase58(),
    configPda: configPda.toBase58(),
    tablePda: tablePda.toBase58(),
    campaignId,
    campaignPda: campaignPda.toBase58(),
    vault: vault.toBase58(),
    bip9Bit,
    confirmations,
    rewardAmount,
    startHeight,
    endHeight,
    bits: REGTEST_BITS,
  };

  mkdirSync(join(__dirname, "..", ".localnet"), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));

  console.log("\nLocalnet bootstrapped:");
  console.log(JSON.stringify(state, null, 2));
}

async function cmdMineClaim(flags: Record<string, string>): Promise<void> {
  if (!existsSync(STATE_PATH)) {
    throw new Error(
      `Missing ${STATE_PATH}. Run \`npm run localnet:up\` first.`,
    );
  }
  const state = JSON.parse(readFileSync(STATE_PATH, "utf8")) as LocalnetState;
  const walletPath =
    flags.wallet ?? process.env.ANCHOR_WALLET ?? "~/.config/solana/id.json";
  const payer = loadKeypair(walletPath);
  const provider = makeProvider(state.rpcUrl, payer);
  const program = new Program(loadIdl(), provider);

  const height = Number(flags.height ?? 1);
  const recipient = flags.recipient
    ? new PublicKey(flags.recipient)
    : payer.publicKey;
  const scriptType = (flags.script ?? "p2wpkh").toLowerCase();
  const payoutScript =
    scriptType === "p2tr"
      ? p2trScript(Buffer.alloc(32, 0x33))
      : p2wpkhScript(Buffer.alloc(20, 0x11));

  const versionWithBit = (0x20000000 | (1 << state.bip9Bit)) >>> 0;
  console.log(
    `Mining synthetic regtest block at height=${height} (+${state.confirmations} confs, bit=${state.bip9Bit}, script=${scriptType})...`,
  );
  const fixture = makeRegtestFixture(
    height,
    recipient,
    payoutScript,
    state.bits,
    versionWithBit,
    state.confirmations,
  );

  const campaignPda = new PublicKey(state.campaignPda);
  const configPda = new PublicKey(state.configPda);
  const tablePda = new PublicKey(state.tablePda);
  const mint = new PublicKey(state.mint);
  const vault = new PublicKey(state.vault);

  const nonce = Array.from(Keypair.generate().publicKey.toBytes());
  const [draftPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("draft"), campaignPda.toBuffer(), Buffer.from(nonce)],
    program.programId,
  );
  const [claimPda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("claim"),
      campaignPda.toBuffer(),
      new BN(height).toArrayLike(Buffer, "le", 4),
    ],
    program.programId,
  );
  const recipientAta = getAssociatedTokenAddressSync(mint, recipient, true);

  const CHUNK_SIZE = 500;
  const useChunked =
    flags.chunked === "true" ||
    fixture.coinbaseTx.length + fixture.merklePath.length > 750;

  if (useChunked) {
    const [bufferPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("buffer"), campaignPda.toBuffer(), Buffer.from(nonce)],
      program.programId,
    );
    const initSig = await program.methods
      .initProofBuffer(
        nonce,
        fixture.height,
        fixture.recipient,
        fixture.payoutScript,
        fixture.coinbaseTx.length,
        fixture.merklePath.length,
      )
      .accounts({
        payer: payer.publicKey,
        config: configPda,
        campaign: campaignPda,
        buffer: bufferPda,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    console.log("init_proof_buffer tx:", initSig);

    for (let offset = 0; offset < fixture.coinbaseTx.length; offset += CHUNK_SIZE) {
      const chunk = fixture.coinbaseTx.subarray(offset, offset + CHUNK_SIZE);
      await program.methods
        .appendProofChunk(nonce, false, offset, chunk)
        .accounts({
          stager: payer.publicKey,
          campaign: campaignPda,
          buffer: bufferPda,
        })
        .rpc();
    }
    for (let offset = 0; offset < fixture.merklePath.length; offset += CHUNK_SIZE) {
      const chunk = fixture.merklePath.subarray(offset, offset + CHUNK_SIZE);
      await program.methods
        .appendProofChunk(nonce, true, offset, chunk)
        .accounts({
          stager: payer.publicKey,
          campaign: campaignPda,
          buffer: bufferPda,
        })
        .rpc();
    }
    const finSig = await program.methods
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
        ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ])
      .rpc();
    console.log("finalize_proof_buffer tx:", finSig);
  } else {
    const stageSig = await program.methods
      .stageClaim(
        nonce,
        fixture.height,
        fixture.recipient,
        fixture.payoutScript,
        fixture.coinbaseTx,
        fixture.merklePath,
      )
      .accounts({
        payer: payer.publicKey,
        config: configPda,
        campaign: campaignPda,
        draft: draftPda,
        systemProgram: SystemProgram.programId,
      })
      .preInstructions([
        ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ])
      .rpc();
    console.log("stage_claim tx:", stageSig);
  }

  const claimSig = await program.methods
    .claim(fixture.height, fixture.headers)
    .accounts({
      payer: payer.publicKey,
      config: configPda,
      mint,
      campaign: campaignPda,
      table: tablePda,
      draft: draftPda,
      claim: claimPda,
      vault,
      recipient,
      recipientAta,
      tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
      associatedTokenProgram: anchor.utils.token.ASSOCIATED_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      stager: payer.publicKey,
    })
    .preInstructions([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    ])
    .rpc();
  console.log("claim tx:      ", claimSig);

  const ata = await getAccount(provider.connection, recipientAta);
  const vaultAcc = await getAccount(provider.connection, vault);
  console.log(
    "block hash:    ",
    Buffer.from(fixture.blockHash).reverse().toString("hex"),
  );
  console.log(
    "recipient ATA: ",
    recipientAta.toBase58(),
    "balance =",
    ata.amount.toString(),
  );
  console.log("vault balance: ", vaultAcc.amount.toString());
}

async function cmdStatus(): Promise<void> {
  if (!existsSync(STATE_PATH)) {
    throw new Error(
      `Missing ${STATE_PATH}. Run \`npm run localnet:up\` first.`,
    );
  }
  const state = JSON.parse(readFileSync(STATE_PATH, "utf8")) as LocalnetState;
  const connection = new Connection(state.rpcUrl, "confirmed");
  const payer = loadKeypair(
    process.env.ANCHOR_WALLET ?? "~/.config/solana/id.json",
  );
  const provider = makeProvider(state.rpcUrl, payer);
  const program = new Program(loadIdl(), provider);
  const accounts = getAccounts(program);

  const config = await accounts.config.fetch(new PublicKey(state.configPda));
  const campaign = await accounts.campaign.fetch(
    new PublicKey(state.campaignPda),
  );
  const vaultAcc = await getAccount(connection, new PublicKey(state.vault));

  console.log(
    JSON.stringify(
      {
        rpcUrl: state.rpcUrl,
        programId: state.programId,
        admin: config.admin.toBase58(),
        paused: config.paused,
        campaignId: campaign.id.toString(),
        heightRange: [campaign.startHeight, campaign.endHeight],
        bip9Bit: campaign.bip9Bit,
        confirmations: campaign.confirmations,
        claimedCount: campaign.claimedCount.toString(),
        maxClaims: campaign.maxClaims.toString(),
        rewardAmount: campaign.rewardAmount.toString(),
        vaultBalance: vaultAcc.amount.toString(),
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const [subcommand, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  switch (subcommand) {
    case "bootstrap":
      await cmdBootstrap(flags);
      break;
    case "mine-claim":
      await cmdMineClaim(flags);
      break;
    case "status":
      await cmdStatus();
      break;
    default:
      console.error(
        "Usage: ts-node scripts/localnet.ts <bootstrap|mine-claim|status> [--flags]",
      );
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
