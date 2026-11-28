# MinerBriber — design

Pay Bitcoin miners in an SPL token for blocks that signal a chosen BIP9 bit, with the
proof checked inside a Solana program.

## 1. Decisions (locked)

| Area | Decision |
|---|---|
| Header validation | Verify PoW in-program; `nBits` checked against an admin-maintained epoch table |
| Miner binding | 35-byte commitment (`MB` \|\| `0x20` \|\| 32-byte Solana pubkey) in coinbase `scriptSig` after the BIP34 height push |
| Reward | Fixed amount per qualifying block, paid immediately from a pre-funded vault |
| Token | Any SPL mint, one vault per campaign |
| BTC address types | P2WPKH and P2TR outputs only |
| Network | Devnet first |
| Claim flow | Two transactions: `stage_claim` then `claim` (Solana 1232-byte tx limit) |

## 2. Trust model

The program proves, without an oracle:

- the 80-byte header hashes to a value at or below the target decoded from its `nBits`;
- the header's `nBits` equals the canonical difficulty stored for its 2016-block epoch;
- the header signals the campaign's BIP9 bit with the correct top three version bits;
- six descendant headers link to it by `prev_block` and also satisfy PoW;
- the coinbase transaction is the leftmost leaf of the header's transaction Merkle tree;
- the coinbase pays the declared P2WPKH/P2TR script;
- the coinbase commits to the claimant's Solana pubkey and the claimed height.

What it does **not** prove:

- **Canonicality.** A miner with hashpower can mine a private chain of 7 blocks at a
  campaign height and claim. Cost is 7 blocks of work. Keep the reward below that cost
  and cap the campaign budget. Six descendants make accidental/orphan claims unlikely;
  a deep reorg after payout is not clawed back.
- **Difficulty correctness.** The admin multisig posts epoch `nBits` values. A wrong
  (easier) value would admit fake blocks; a wrong (harder) value would deny claims.
  Entries are immutable once written and the singleton 64-epoch table covers ~2.46 years
  (~129,024 blocks); v2 replaces it with permissionless header-chain retargeting.
- **Pool honesty.** The pool constructs the coinbase. A miner must confirm its pubkey
  is in the template before hashing.

The admin can pause claims and withdraw unclaimed vault funds. Use a 2-of-3 multisig
and publish the table entries before each epoch starts.

## 3. Why two transactions

Solana's packet limit is 1232 bytes including signatures and account keys.

For smaller proofs, `stage_claim` carries the proof material in a single transaction:

```
8 discriminator + 32 draft_nonce + 4 height + 32 recipient
+ (4 + 34) payout_script + (4 + 390) coinbase_tx + (4 + 416) merkle_path = 928
6 account keys (192) + tx overhead (~111) = ~1231 bytes
```

For larger proofs (stripped coinbases up to 1,024 bytes and Merkle paths up to 32 hashes /
1,024 bytes), chunked staging splits the upload across multiple transactions via a
temporary `ProofBuffer` PDA:

1. `init_proof_buffer` allocates the 2,208-byte `ProofBuffer` PDA with target lengths.
2. `append_proof_chunk` uploads sequential chunks of `coinbase_tx` and `merkle_path`.
3. `finalize_proof_buffer` validates the assembled coinbase and Merkle root, creates the
   finalized `ClaimDraft` PDA, and closes `ProofBuffer` (refunding its rent to the payer).
   An abandoned buffer can be reclaimed via `close_proof_buffer`.

`claim` carries only the header chain:

```
8 discriminator + 4 height + (4 + 7*80) headers = 576
14 account keys (448) + tx overhead (~120) = ~1144 bytes
```

Six confirmations (7 headers) is the maximum that fits without an address lookup
table. The staged draft (`finalized == true`) is closed on success; its rent returns to
the stager.

## 4. Accounts

All PDAs are owned by the program.

| Account | Seeds | Size (bytes) | Purpose |
|---|---|---|---|
| `Config` | `["config"]` | 42 | admin, paused flag |
| `DifficultyTable` | `["difficulty"]` | 273 | `start_epoch`, `[u32; 64]` bits |
| `Campaign` | `["campaign", id_le]` | 115 | mint, reward, height range, bit, limits |
| `ProofBuffer` | `["buffer", campaign, nonce]` | 2208 | temporary chunked upload buffer (closed on finalize) |
| `ClaimDraft` | `["draft", campaign, nonce]` | 150 | staged coinbase proof, recipient, `finalized` flag |
| `Claim` | `["claim", campaign, height_le]` | 117 | one payout per campaign height |
| Vault | ATA(campaign, mint) | ~165 | reward tokens |
| Recipient ATA | ATA(recipient, mint) | ~165 | created on claim if absent |

`DifficultyTable` covers epochs `[start_epoch, start_epoch + 64)`. A campaign's height
range must fit inside that window. Slot `0` means unset; a claim fails if the epoch
covering any supplied header is unset.

## 5. Instructions

| Instruction | Signer | Accounts | Effect |
|---|---|---|---|
| `initialize_config(admin)` | admin | config, program, program_data, system | verify BPF upgrade authority (`ProgramData`), create config |
| `update_admin(new_admin)` | admin | config | rotate admin (rejects default pubkey) |
| `initialize_difficulty_table(start_epoch)` | admin | config, table, system | create 64-slot table |
| `set_epoch_bits(epoch, bits)` | admin | config, table | write one immutable slot |
| `create_campaign(id, reward, start_h, end_h, bit, confs, max_claims)` | admin | config, table, campaign, system | create campaign |
| `fund_campaign(amount)` | admin | campaign, mint, vault, admin ATA, token, ATA program, system | create vault, transfer in |
| `stage_claim(nonce, height, recipient, payout_script, coinbase_tx, merkle_path)` | payer | config, campaign, draft, system | fast-path single-tx staging: check `claimed_count < max_claims`, validate coinbase, store Merkle root (`finalized = true`) |
| `init_proof_buffer(nonce, height, recipient, payout_script, coinbase_len, merkle_len)` | payer | config, campaign, buffer, system | allocate `ProofBuffer` PDA for multi-tx chunked upload |
| `append_proof_chunk(nonce, is_merkle, offset, data)` | stager | campaign, buffer | sequentially append coinbase or Merkle path bytes to `ProofBuffer` |
| `finalize_proof_buffer(nonce)` | payer (`stager`) | config, campaign, buffer, draft, system | validate assembled proof, create finalized `ClaimDraft`, close `ProofBuffer` |
| `close_proof_buffer(nonce)` | anyone | campaign, buffer, stager | reclaim `ProofBuffer` rent (stager immediately; anyone else after 1 hour) |
| `claim(height, headers)` | payer | config, campaign, table, draft, claim, mint, vault, recipient, recipient ATA, token, ATA program, system, stager | require `draft.finalized`, validate header chain, pay, close draft |
| `close_draft()` | anyone | draft, stager | reclaim rent (stager immediately; anyone else after 1 hour) |
| `set_paused(paused)` | admin | config | pause staging/claims |
| `withdraw_campaign(amount)` | admin | config, campaign, mint, vault, admin ATA, token | withdraw remaining funds |
| `close_campaign()` | admin | config, mint, campaign, vault, token | close empty vault and campaign, return rent to admin |

Campaign creation requires `1 <= confirmations <= 6`, `bit <= 28`, `reward > 0`,
`max_claims > 0`, and both `start_height` and `end_height + confirmations` inside the
64-epoch `DifficultyTable` window. `create_campaign` does not require the epoch slots to
be populated yet; `claim` does.

## 6. Validation

### 6.1 Header and PoW

An 80-byte header is `version:i32 | prev_block:[32] | merkle_root:[32] | time:u32 |
bits:u32 | nonce:u32`, all little-endian. `block_hash = SHA256(SHA256(header))`.

Decode the compact target:

```
exponent = bits >> 24
mantissa = bits & 0x007fffff
reject if bits & 0x00800000 != 0   // negative
reject if mantissa == 0
reject if exponent < 3 || exponent > 32
target = mantissa << (8 * (exponent - 3))   // 256-bit little-endian
```

Compare `block_hash <= target` as 256-bit little-endian integers, most-significant
byte first. Reject `target == 0`.

### 6.2 Difficulty table

For header at height `h`, `epoch = h / 2016`. Require:

```
table.start_epoch <= epoch < table.start_epoch + 64
table.bits[epoch - table.start_epoch] != 0
header.bits == table.bits[epoch - table.start_epoch]
```

The table entry is written once by the admin and cannot be updated. This prevents a
claimant from choosing an easier target and prevents retroactive table edits.

### 6.3 BIP9

For the rewarded header only:

```
(version & 0xE0000000) == 0x20000000
(version & (1 << bit)) != 0
bit <= 28
```

Descendant headers only need valid PoW, correct difficulty, and `prev_block` linkage.
BIP9's 2016-block periods and median-time-past are not enforced; the campaign's
`[start_height, end_height]` range is the signaling window.

### 6.4 Header chain

`headers` is packed as `7 * 80` bytes (six confirmations). For `i` in `0..=6`:

- parse header `i`, compute its hash, verify PoW against `table.bits[(height+i)/2016]`;
- for `i > 0`, require `header[i].prev_block == hash(header[i-1])`;
- for `i == 0`, require `header[0].merkle_root == draft.merkle_root` and the BIP9 check.

This proves six descendants, not canonical inclusion. See trust model.

### 6.5 Coinbase and Merkle inclusion

`stage_claim` parses the **stripped** coinbase transaction (no witness data; the txid
is defined over the stripped serialization):

- exactly one input, `prev_txid == 0`, `prev_index == 0xffffffff`;
- `scriptSig` starts with the BIP34 height push; the decoded height equals `height`;
- `scriptSig` after the BIP34 height push contains the 35-byte commitment `MB` (`0x4d 0x42`) `|| 0x20 || recipient`;
- at least one output has `scriptPubKey == payout_script` and `value > 0`;
- `payout_script` is exactly `00 14 <20 bytes>` (P2WPKH) or `51 20 <32 bytes>` (P2TR);
- `txid = SHA256(SHA256(stripped_tx))`.

Because the coinbase is transaction index 0, every Merkle step is a left child:

```
h = txid
for sibling in merkle_path.chunks(32):
    h = SHA256(SHA256(h || sibling))
require h == header[0].merkle_root
```

The path length is capped at 32 hashes. A valid path is an inclusion proof under the
header's root; the coinbase txid binds the parsed payout script and pubkey commitment.

### 6.6 Uniqueness and payout

`Claim` is seeded by `(campaign, height)`, so `init` fails on a second claim for the
same height. The payout recipient is `draft.recipient`, fixed at staging time and
bound to the coinbase. The claim is permissionless: anyone may submit it, but the
tokens always go to the committed pubkey's ATA.

`transfer_checked` uses the mint's decimals. The vault must hold `reward_amount`;
otherwise the token program fails the transaction.

## 7. Claim flow

```mermaid
flowchart TD
    A[Frontend: pick a signaling block] --> B[Fetch header, txids, coinbase hex]
    B --> C[Build Merkle path for tx index 0]
    C --> D[Verify PoW, version bit, coinbase payout + pubkey locally]
    D --> E[stage_claim: store Merkle root + recipient in ClaimDraft]
    E --> F[claim: submit 7 linked headers]
    F --> G{Program checks}
    G -->|pass| H[Create Claim PDA, transfer reward to recipient ATA, close draft]
    G -->|fail| I[Tx reverts; draft remains for retry or close_draft]
```

`stage_claim` and `claim` are separate transactions. The frontend can send them
sequentially; if `claim` fails, the draft survives until `close_draft`.

## 8. Frontend

### Fetch

- `GET https://mempool.space/api/blocks` — recent block summaries.
- `GET /api/block/:hash` — header fields and ordered `txids`.
- `GET /api/tx/:txid/hex` — coinbase transaction; strip witness data for the txid.
- Build the Merkle path from `txids` using Bitcoin's odd-duplicate rule, starting at
  index 0. Verify the fold locally before submitting.

### Submit

1. Connect a Solana wallet; select a campaign and a signaling block in range.
2. Derive the recipient pubkey from the miner's coinbase commitment. If the block's
   `scriptSig` does not contain the connected wallet, show the commitment warning.
3. `stage_claim` with height, recipient, payout script, stripped coinbase, Merkle path.
4. `claim` with the packed 7 headers. Request ~200k compute units.
5. Show the explorer link and the recipient ATA balance.

### Miner setup

The mining pool must let the miner append `MB` (`0x4d 0x42`) `|| 0x20 || solana_pubkey`
(35 bytes) to the coinbase `scriptSig` after the BIP34 height push. Pools that expose a
custom coinbase tag or extranonce field can do this. The miner keeps its normal BTC
payout address; no BTC key signature is required. Verify the pool template before
hashing: whoever controls the coinbase controls the Solana recipient.

## 9. Security analysis

| Threat | Mitigation |
|---|---|
| Fake header with easy target | `nBits` must equal immutable table entry; PoW checked |
| Fake coinbase / payout | txid + Merkle root bind the parsed transaction to the header |
| Claim another miner's block | `scriptSig` after the BIP34 height push must contain the domain-separated 35-byte commitment `MB\x20 \|\| pubkey`, preventing griefers from claiming a block using an arbitrary 32-byte window of `scriptSig` |
| Front-run a claim | recipient is fixed by the coinbase commitment, not the submitter |
| Double payout for one height | `Claim` PDA seeded by `(campaign, height)` |
| Grief a draft | draft nonce is permissionless; a bogus draft cannot block the real one |
| Draft rent lock | `close_draft` returns rent to the stager (immediately for stager, after 1 hour for anyone else) |
| Private-fork farming | 7-block chain required; keep reward below 7 blocks of work |
| Admin posts easier bits | 2-of-3 multisig, immutable entries, bounded table, campaign budget |
| Deep reorg after payout | six confirmations; no clawback; campaign height range bounds exposure |
| Token decimal mismatch | `transfer_checked` with mint decimals |
| Underfunded vault | transfer fails atomically; fund before campaign start |
| Pool redirects coinbase | miner verifies the template; pool is trusted at block construction |

Residual risks are the admin difficulty oracle and the absence of canonicality proofs.
Both are explicit v1 tradeoffs; v2 replaces the table with a permissionless header
chain and retarget validation.

## 10. Costs and compute

- Table: 273 bytes (~0.0028 SOL rent-exempt).
- Campaign: 115 bytes (~0.0017 SOL).
- ProofBuffer: 2208 bytes (temporary; refunded on `finalize_proof_buffer` or `close_proof_buffer`).
- Draft: 150 bytes (~0.0019 SOL), refunded on claim.
- Claim: 117 bytes (~0.0017 SOL), retained.
- ATA: ~165 bytes (~0.0020 SOL) per recipient, paid by the claim submitter.
- `stage_claim` hashes the coinbase and Merkle path (1 coinbase + up to 32 siblings;
  ~14 double-SHA256 ops for a typical 13-sibling block) and performs no CPI.
- `claim` hashes only the 7 headers (7 double-SHA256 ops) plus one `transfer_checked`
  CPI. Budget < 100k CU; request 200k.

## 11. Test plan

### Unit (Rust, `bitcoin.rs`)

- `target_from_bits`: canonical mainnet values, negative/zero/overflow rejection.
- 256-bit compare: equal, below, above, boundary.
- Header hash against known mainnet header.
- Varint: 1/3/5/9-byte forms, truncation.
- BIP34 height: minimal encoding, negative, non-minimal, truncation.
- Coinbase parser: valid tx, witness marker rejection, wrong prevout, missing payout,
  missing pubkey, trailing bytes.
- Merkle fold: single tx (empty path), 2/3/odd tx counts, wrong sibling.

### Integration (Anchor, local validator)

Synthetic regtest fixture generated in TS:

- height 1, `bits = 0x207fffff`, version `0x20000004` (bit 2), coinbase scriptSig
  `01 01 4d 42 20 <solana_pubkey>`, one P2WPKH output, single-tx Merkle root = txid.
- child at height 2 with `prev_block = hash(header1)`, mined to the same target.
- table epoch 0 = `0x207fffff`; campaign height 1, bit 2, one confirmation.

Cases:

1. Happy path: stage + claim pays the recipient ATA and creates the `Claim` PDA.
2. Duplicate claim for the same height fails.
3. Version bit clear fails.
4. Wrong `nBits` (not in table) fails.
5. Broken `prev_block` linkage fails.
6. Payout script absent from coinbase fails.
7. Pubkey absent from `scriptSig` fails.
8. Height mismatch between BIP34 and argument fails.
9. Merkle root mismatch fails.
10. Paused config fails.
11. Insufficient vault balance fails.
12. `close_draft` before/after expiry.

### Regression

- One real mainnet taproot-signaling header (bit 2 set) with its real coinbase and
  Merkle path, to catch endianness/hash regressions. The real coinbase will not contain
  the test pubkey, so this fixture asserts PoW/target/Merkle only, not the happy path.

### Devnet E2E

Create mint, config, table, campaign; fund vault; run stage + claim from the web app;
verify balances and explorer state.

## 12. Roadmap

- v2: permissionless header chain with parent linkage and retarget validation from a
  checkpoint, replacing the singleton 64-epoch (~2.46 year / ~129,024 block) admin
  difficulty table.
- v2: address lookup tables to support more than six confirmations in one claim.
- v2: optional ECDSA binding for P2PKH/P2WPKH miners, and Schnorr verification for
  P2TR key-path proofs.
- v2: pro-rata reward pools, per-miner caps, and campaign refunds.
- v3: indexer + dashboard for signaling coverage and payout history.

## 13. Scaffold

```
programs/miner-briber/src/
  lib.rs           program entrypoints
  state.rs         PDAs, account layouts, event
  instructions.rs  account constraints + handlers
  bitcoin.rs       header/target/Merkle/coinbase parsing (with unit tests)
  error.rs         error codes
tests/
  fixtures.ts      synthetic regtest block builder (valid PoW at 0x207fffff)
  miner_briber.ts  happy path, duplicate claim, missing version bit
```

```
anchor build
anchor test
```

Verified locally: 8 Rust unit tests and 3 integration tests pass. The integration
happy path uses six confirmations (7 linked headers), proving the maximum-size
`claim` transaction fits the 1232-byte packet limit. Single-tx `stage_claim` remains
available as a fast path for smaller proofs, while multi-tx chunked staging
(`init_proof_buffer` -> `append_proof_chunk` -> `finalize_proof_buffer`) supports
stripped coinbases up to 1,024 bytes and Merkle paths up to 32 hashes (1,024 bytes).

`anchor build` pins six transitive crates in `programs/miner-briber/Cargo.toml`
because Solana 2.3's platform-tools ship Rust 1.84, which predates edition2024.
