# MinerBriber

Pay Bitcoin miners in an SPL token on Solana for blocks signaling a chosen BIP9 version bit, with PoW, difficulty, coinbase commitment, and Merkle inclusion verified on-chain without an oracle.

## How it works

1. **Admin setup** — The program's upgrade authority initializes global `Config`, creates a 64-epoch `DifficultyTable` (`nBits` per 2,016-block epoch, immutable once written), and creates + funds a `Campaign` (SPL mint, reward per block, `[start_height, end_height]`, BIP9 bit `0..=28`, confirmations `1..=6`, `max_claims`).
2. **Miner commitment** — The miner (or pool) embeds `MB` (`0x4d 0x42`) `|| 0x20 || <32-byte Solana pubkey>` in the coinbase `scriptSig` after the BIP34 height push, and pays a P2WPKH or P2TR output.
3. **Stage proof** — Submit the stripped coinbase transaction and index-0 Merkle path to create a `ClaimDraft`:
   - **Fast path (single tx):** `stage_claim` for proofs that fit in Solana's 1,232-byte transaction limit.
   - **Chunked path (multi-tx):** `init_proof_buffer` → `append_proof_chunk` (×N) → `finalize_proof_buffer` for large coinbases (up to 1,024 bytes) and deep Merkle paths (up to 32 hashes / 1,024 bytes). Buffer rent is refunded on finalize.
4. **Claim reward** — `claim` submits `1 + confirmations` linked 80-byte Bitcoin headers (up to 7 headers / 6 confirmations), verifies PoW and `nBits` against `DifficultyTable`, checks the BIP9 bit and Merkle root, transfers `reward_amount` via `transfer_checked` to the committed recipient's ATA, records a `(campaign, height)` `Claim` PDA to prevent double payouts, and closes the `ClaimDraft` returning rent to the stager.

See [`DESIGN.md`](DESIGN.md) for the full protocol specification, trust model, and account layouts.

## Repository layout

```
programs/miner-briber/src/
  lib.rs            Anchor program entrypoints
  state.rs          PDAs (Config, DifficultyTable, Campaign, ProofBuffer, ClaimDraft, Claim) & events
  instructions.rs   Account constraints and instruction handlers
  bitcoin.rs        Header, compact target, BIP34, varint, coinbase, and Merkle verification
  error.rs          Custom Anchor error codes
tests/
  fixtures.ts       Synthetic Bitcoin regtest block/coinbase/Merkle builder (valid PoW at 0x207fffff)
  miner_briber.ts   End-to-end Anchor integration tests
scripts/
  localnet.sh       Local validator lifecycle (up, test, demo, status, down, reset)
  localnet.ts       CLI to bootstrap localnet state and mine/claim synthetic blocks
app/
  src/
    App.tsx        Web claim console (mempool.space proof fetcher + Solana wallet claim flow)
    lib/bitcoin.ts Browser Bitcoin header, SegWit stripper, BIP34, and Merkle path builder
    lib/mempool.ts mempool.space REST client (mainnet, signet, testnet4)
    lib/solana.ts  Anchor client (auto-selects single-tx stage_claim vs chunked ProofBuffer)
    lib/regtest.ts Browser synthetic regtest miner for localnet testing
DESIGN.md           Architecture, validation rules, and threat model
```

## Prerequisites

- Rust + Solana CLI (`solana-cli` / `solana-test-validator` 2.3+)
- Anchor CLI (`0.31.1`)
- Node.js 20+ and npm
- A Solana keypair at `~/.config/solana/id.json` (override with `ANCHOR_WALLET`)

## Build & test

```bash
npm install

# Rust unit tests (Bitcoin parsing, BIP34, varints, coinbase, Merkle, genesis hash)
npm run test:rust

# Full localnet Anchor integration suite (builds, starts validator, deploys with upgrade authority, runs tests, stops)
npm test
```

> **Note:** `npm test` deploys the program via `anchor deploy` onto a fresh `solana-test-validator` so `initialize_config` exercises the real BPF Upgradeable Loader `ProgramData` upgrade-authority check.

## Local testnet sandbox

Spin up a persistent local validator with a deployed program, bootstrapped `Config`, `DifficultyTable` (epochs 0–1 at regtest difficulty `0x207fffff`), SPL mint, and funded campaign:

```bash
# 1. Start validator, deploy, and bootstrap state (saved in .localnet/state.json)
npm run localnet:up

# 2. Run the demo: mine & claim height 1 (P2WPKH) and height 128 (P2TR), then print status
npm run localnet:demo

# 3. Mine & claim any custom height / script / recipient
npm run localnet:claim -- --height 42 --script p2tr
npm run localnet:claim -- --height 43 --script p2wpkh --recipient <SOLANA_PUBKEY>

# 4. Inspect on-chain config, campaign, and vault balances
npm run localnet:status

# 5. Stop validator (or wipe .localnet/ ledger and state)
npm run localnet:down
npm run localnet:reset
```

## Web App

A client-side React + Vite claim console lives in `app/`. Give it any Bitcoin blockhash or height and it:

1. Fetches the header, `confirmations` descendant headers, ordered txids, and raw coinbase hex directly from `mempool.space` (mainnet, signet, or testnet4).
2. Strips SegWit witness data, decodes BIP34 height, extracts the `MB\x20<pubkey>` recipient commitment and eligible P2WPKH/P2TR outputs, builds the index-0 Merkle path, and verifies PoW, BIP9 signaling, Merkle root, and on-chain `DifficultyTable` locally.
3. Connects to Phantom/Solflare and submits either single-tx `stage_claim` or multi-tx `ProofBuffer` chunks followed by `claim`.

```bash
# Start localnet sandbox (optional, for testing against localnet)
npm run localnet:up

# Run the web app
npm --prefix app install
npm run app:dev
```

### Screenshots

**Live `mempool.space` mainnet block inspection** (fetches block `#880,000` + 6 descendant headers, 562 txids, strips coinbase witness, folds 10-level Merkle path, and runs pre-flight checks):

![MinerBriber mempool.space mainnet block inspection](docs/screenshots/mempool-inspect.png)

**Ready-to-claim regtest block against live localnet** (all 8 pre-flight checks passing against on-chain Campaign #1 & DifficultyTable):

![MinerBriber ready-to-claim regtest proof](docs/screenshots/regtest-ready.png)

## Instructions

| Instruction | Signer | Purpose |
|---|---|---|
| `initialize_config(admin)` | Upgrade authority | Create global `Config` PDA |
| `update_admin(new_admin)` | Admin | Rotate global admin pubkey |
| `set_paused(paused)` | Admin | Pause/unpause staging and claims |
| `initialize_difficulty_table(start_epoch)` | Admin | Create 64-epoch `DifficultyTable` PDA |
| `set_epoch_bits(epoch, bits)` | Admin | Write immutable `nBits` for an epoch |
| `create_campaign(...)` | Admin | Create a BIP9 signaling campaign |
| `fund_campaign(amount)` | Admin | Create vault ATA (if needed) and deposit rewards |
| `withdraw_campaign(amount)` | Admin | Withdraw unclaimed tokens from vault |
| `close_campaign()` | Admin | Close empty vault and campaign PDA, reclaiming rent |
| `stage_claim(...)` | Anyone | Single-tx coinbase + Merkle proof staging |
| `init_proof_buffer(...)` | Anyone | Start multi-tx chunked proof upload |
| `append_proof_chunk(...)` | Stager | Append sequential coinbase or Merkle path bytes |
| `finalize_proof_buffer(...)` | Stager | Validate buffered proof, create `ClaimDraft`, close buffer |
| `close_proof_buffer(...)` | Stager / anyone after 1h | Reclaim rent from an abandoned proof buffer |
| `claim(height, headers)` | Anyone | Verify header chain PoW/BIP9, pay recipient ATA, close draft |
| `close_draft()` | Stager / anyone after 1h | Reclaim rent from an unclaimed draft |

## Testing status

### Tested

- **Rust unit tests (`cargo test`)** — 11 tests covering compact target decoding, 256-bit little-endian PoW comparison, BIP9 version signaling, BIP34 height decoding (including minimal sign-padded heights like `128` and `32_768`), canonical CompactSize varints, `parse_coinbase` (P2WPKH/P2TR, witness rejection, `MB\x20` commitment enforcement, bad prevout/payout/trailing bytes), multi-leaf Merkle folding, and the Bitcoin mainnet genesis block header hash.
- **Anchor integration suite (`npm test`)** — 19 end-to-end tests against a real `solana-test-validator` deployed via BPF Upgradeable Loader (`ProgramData` upgrade-authority check), exercising P2WPKH + 6 confirmations, P2TR + 3-tx Merkle path + height `128`, oversized proofs via multi-tx `ProofBuffer` chunking (>1,340B payload), duplicate claims, invalid version/difficulty/chain/Merkle/height/recipient/payout, pause/unpause, `close_draft`, `close_proof_buffer`, `max_claims`, underfunded vault, `withdraw_campaign`, `close_campaign`, and `update_admin`.
- **Localnet sandbox (`npm run localnet:up` + `npm run localnet:demo`)** — full deploy, bootstrap, and synthetic regtest PoW claims at heights `1` and `128` with verified SPL token transfers.
- **Web app (`app/`)** — TypeScript + Vite production build (`npm run app:build`), live headless-browser fetch and local verification of Bitcoin mainnet block `#880,000` (+ 6 descendant headers, 562 txids, stripped coinbase, 10-level Merkle path) from `mempool.space`, and in-browser regtest mining + 8/8 pre-flight checks against a live localnet validator.

### Not yet tested

- **Browser wallet signing flow** — Phantom/Solflare wallet connection and on-chain transaction submission from the web UI have not been clicked through with a live browser extension wallet.
- **Live Bitcoin node (`bitcoind`) / signet / testnet4 / mainnet claim** — on-chain claims have only been executed with synthetic regtest blocks (`0x207fffff`), not a real mined block containing an `MB\x20<pubkey>` coinbase commitment from a mining pool or `bitcoind`.
- **Solana devnet / mainnet deployment** — the program has only been deployed and tested on localnet, not Solana devnet or mainnet-beta.
- **Independent security audit** — the program has only undergone internal static review; do not use with real funds on mainnet without an external audit.
