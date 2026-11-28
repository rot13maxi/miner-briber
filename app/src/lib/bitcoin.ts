import { PublicKey } from "@solana/web3.js";

export const COMMITMENT_PREFIX = new Uint8Array([0x4d, 0x42, 0x20]); // "MB\x20"
export const HEADER_LEN = 80;
export const MAX_COINBASE_LEN = 1024;
export const MAX_MERKLE_DEPTH = 32;

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, "");
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function reverseBytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[i] = bytes[bytes.length - 1 - i];
  }
  return out;
}

export function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return new Uint8Array(digest);
}

export async function sha256d(data: Uint8Array): Promise<Uint8Array> {
  return sha256(await sha256(data));
}

export interface ParsedHeader {
  raw: Uint8Array;
  version: number;
  prevBlock: Uint8Array;
  merkleRoot: Uint8Array;
  time: number;
  bits: number;
  nonce: number;
  hash: Uint8Array;
  displayHash: string;
}

export async function parseHeader(raw: Uint8Array): Promise<ParsedHeader> {
  if (raw.length !== HEADER_LEN) {
    throw new Error(`Header must be 80 bytes, got ${raw.length}`);
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = view.getInt32(0, true);
  const prevBlock = raw.slice(4, 36);
  const merkleRoot = raw.slice(36, 68);
  const time = view.getUint32(68, true);
  const bits = view.getUint32(72, true);
  const nonce = view.getUint32(76, true);
  const hash = await sha256d(raw);
  return {
    raw,
    version,
    prevBlock,
    merkleRoot,
    time,
    bits,
    nonce,
    hash,
    displayHash: bytesToHex(reverseBytes(hash)),
  };
}

export function targetFromBits(bits: number): Uint8Array {
  const exponent = bits >>> 24;
  const mantissa = bits & 0x007fffff;
  if ((bits & 0x00800000) !== 0 || mantissa === 0 || exponent < 3 || exponent > 32) {
    throw new Error(`Invalid compact target 0x${bits.toString(16)}`);
  }
  const target = new Uint8Array(32);
  const offset = exponent - 3;
  target[offset] = mantissa & 0xff;
  target[offset + 1] = (mantissa >>> 8) & 0xff;
  target[offset + 2] = (mantissa >>> 16) & 0xff;
  return target;
}

export function meetsTarget(hash: Uint8Array, target: Uint8Array): boolean {
  for (let i = 31; i >= 0; i--) {
    if (hash[i] < target[i]) return true;
    if (hash[i] > target[i]) return false;
  }
  return true;
}

export function versionSignalsBit(version: number, bit: number): boolean {
  const u32 = version >>> 0;
  return (
    bit >= 0 &&
    bit <= 28 &&
    ((u32 & 0xe0000000) >>> 0) === 0x20000000 &&
    ((u32 & (1 << bit)) >>> 0) !== 0
  );
}

function readVarint(
  data: Uint8Array,
  pos: { i: number },
): number {
  if (pos.i >= data.length) throw new Error("Truncated varint");
  const first = data[pos.i++];
  if (first <= 0xfc) return first;
  if (first === 0xfd) {
    if (pos.i + 2 > data.length) throw new Error("Truncated varint (fd)");
    const val = data[pos.i] | (data[pos.i + 1] << 8);
    pos.i += 2;
    if (val < 0xfd) throw new Error("Non-canonical varint");
    return val;
  }
  if (first === 0xfe) {
    if (pos.i + 4 > data.length) throw new Error("Truncated varint (fe)");
    const view = new DataView(data.buffer, data.byteOffset + pos.i, 4);
    const val = view.getUint32(0, true);
    pos.i += 4;
    if (val < 0x10000) throw new Error("Non-canonical varint");
    return val;
  }
  throw new Error("64-bit varint unsupported in coinbase");
}

function writeVarint(value: number): Uint8Array {
  if (value <= 0xfc) return new Uint8Array([value]);
  if (value <= 0xffff) {
    return new Uint8Array([0xfd, value & 0xff, (value >>> 8) & 0xff]);
  }
  const out = new Uint8Array(5);
  out[0] = 0xfe;
  new DataView(out.buffer).setUint32(1, value, true);
  return out;
}

/**
 * Strips SegWit marker/flag (00 01) and witness stacks from a raw Bitcoin transaction.
 * If already non-witness, returns the original bytes unchanged.
 */
export function stripWitness(rawTx: Uint8Array): Uint8Array {
  const pos = { i: 0 };
  if (rawTx.length < 10) throw new Error("Transaction too short");
  const version = rawTx.slice(0, 4);
  pos.i = 4;

  const isSegwit = rawTx[pos.i] === 0x00 && rawTx[pos.i + 1] === 0x01;
  if (!isSegwit) {
    return rawTx;
  }
  pos.i += 2;

  const parts: Uint8Array[] = [version];
  const inCount = readVarint(rawTx, pos);
  parts.push(writeVarint(inCount));

  for (let i = 0; i < inCount; i++) {
    const start = pos.i;
    pos.i += 36; // prev_txid (32) + prev_index (4)
    const scriptLen = readVarint(rawTx, pos);
    pos.i += scriptLen + 4; // scriptSig + sequence
    if (pos.i > rawTx.length) throw new Error("Truncated tx input");
    parts.push(rawTx.slice(start, pos.i));
  }

  const outCount = readVarint(rawTx, pos);
  parts.push(writeVarint(outCount));

  for (let i = 0; i < outCount; i++) {
    const start = pos.i;
    pos.i += 8; // value
    const scriptLen = readVarint(rawTx, pos);
    pos.i += scriptLen;
    if (pos.i > rawTx.length) throw new Error("Truncated tx output");
    parts.push(rawTx.slice(start, pos.i));
  }

  // Skip witness stack for each input
  for (let i = 0; i < inCount; i++) {
    const stackItems = readVarint(rawTx, pos);
    for (let s = 0; s < stackItems; s++) {
      const itemLen = readVarint(rawTx, pos);
      pos.i += itemLen;
      if (pos.i > rawTx.length) throw new Error("Truncated witness item");
    }
  }

  if (pos.i + 4 !== rawTx.length) {
    throw new Error("Trailing bytes or invalid locktime in witness tx");
  }
  parts.push(rawTx.slice(pos.i, pos.i + 4)); // locktime
  return concatBytes(...parts);
}

export interface PayoutOutput {
  index: number;
  type: "P2WPKH" | "P2TR";
  valueSats: bigint;
  script: Uint8Array;
  scriptHex: string;
}

export interface ParsedCoinbase {
  strippedTx: Uint8Array;
  txid: Uint8Array;
  displayTxid: string;
  bip34Height: number;
  scriptSig: Uint8Array;
  scriptSigText: string;
  recipientPubkey: PublicKey | null;
  eligibleOutputs: PayoutOutput[];
}

export function parseBip34Height(scriptSig: Uint8Array): {
  height: number;
  consumed: number;
} {
  if (scriptSig.length === 0) throw new Error("Empty coinbase scriptSig");
  const len = scriptSig[0];
  if (len === 0 || len > 5 || 1 + len > scriptSig.length) {
    throw new Error("Invalid BIP34 height push");
  }
  const num = scriptSig.slice(1, 1 + len);
  if ((num[len - 1] & 0x80) !== 0) {
    throw new Error("Negative BIP34 height");
  }
  if (len > 1 && num[len - 1] === 0 && (num[len - 2] & 0x80) === 0) {
    throw new Error("Non-minimal BIP34 height");
  }
  let value = 0;
  for (let i = 0; i < len; i++) {
    value += num[i] * Math.pow(256, i);
  }
  return { height: value, consumed: 1 + len };
}

export async function parseCoinbaseTx(rawTx: Uint8Array): Promise<ParsedCoinbase> {
  const strippedTx = stripWitness(rawTx);
  const pos = { i: 4 }; // skip version
  const inCount = readVarint(strippedTx, pos);
  if (inCount !== 1) throw new Error(`Expected 1 coinbase input, got ${inCount}`);

  const prevTxid = strippedTx.slice(pos.i, pos.i + 32);
  if (!prevTxid.every((b) => b === 0)) {
    throw new Error("Coinbase prev_txid must be 32 zero bytes");
  }
  pos.i += 32;
  const prevIdx = new DataView(
    strippedTx.buffer,
    strippedTx.byteOffset + pos.i,
    4,
  ).getUint32(0, true);
  if (prevIdx !== 0xffffffff) {
    throw new Error("Coinbase prev_index must be 0xffffffff");
  }
  pos.i += 4;

  const scriptLen = readVarint(strippedTx, pos);
  const scriptSig = strippedTx.slice(pos.i, pos.i + scriptLen);
  pos.i += scriptLen + 4; // scriptSig + sequence

  const outCount = readVarint(strippedTx, pos);
  const eligibleOutputs: PayoutOutput[] = [];
  for (let i = 0; i < outCount; i++) {
    const view = new DataView(
      strippedTx.buffer,
      strippedTx.byteOffset + pos.i,
      8,
    );
    const valueSats = view.getBigUint64(0, true);
    pos.i += 8;
    const outLen = readVarint(strippedTx, pos);
    const script = strippedTx.slice(pos.i, pos.i + outLen);
    pos.i += outLen;

    if (valueSats > 0n) {
      if (script.length === 22 && script[0] === 0x00 && script[1] === 0x14) {
        eligibleOutputs.push({
          index: i,
          type: "P2WPKH",
          valueSats,
          script,
          scriptHex: bytesToHex(script),
        });
      } else if (
        script.length === 34 &&
        script[0] === 0x51 &&
        script[1] === 0x20
      ) {
        eligibleOutputs.push({
          index: i,
          type: "P2TR",
          valueSats,
          script,
          scriptHex: bytesToHex(script),
        });
      }
    }
  }

  const { height: bip34Height, consumed } = parseBip34Height(scriptSig);

  // Scan after BIP34 height push for "MB\x20" + 32-byte Solana pubkey
  let recipientPubkey: PublicKey | null = null;
  const tail = scriptSig.slice(consumed);
  for (let i = 0; i + 35 <= tail.length; i++) {
    if (
      tail[i] === COMMITMENT_PREFIX[0] &&
      tail[i + 1] === COMMITMENT_PREFIX[1] &&
      tail[i + 2] === COMMITMENT_PREFIX[2]
    ) {
      recipientPubkey = new PublicKey(tail.slice(i + 3, i + 35));
      break;
    }
  }

  const scriptSigText = Array.from(tail)
    .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : "."))
    .join("");

  const txid = await sha256d(strippedTx);
  return {
    strippedTx,
    txid,
    displayTxid: bytesToHex(reverseBytes(txid)),
    bip34Height,
    scriptSig,
    scriptSigText,
    recipientPubkey,
    eligibleOutputs,
  };
}

/**
 * Computes the index-0 (coinbase) Merkle sibling path and resulting root
 * from an ordered array of internal-byte-order (little-endian) 32-byte txids.
 */
export async function computeIndex0MerklePath(
  internalTxids: Uint8Array[],
): Promise<{ path: Uint8Array; root: Uint8Array; depth: number }> {
  if (internalTxids.length === 0) {
    throw new Error("Block must contain at least one transaction");
  }
  const siblings: Uint8Array[] = [];
  let level = internalTxids.slice();

  while (level.length > 1) {
    if (level.length % 2 === 1) {
      level.push(level[level.length - 1]);
    }
    siblings.push(level[1]);
    const nextLevel: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      nextLevel.push(await sha256d(concatBytes(level[i], level[i + 1])));
    }
    level = nextLevel;
  }

  return {
    path: concatBytes(...siblings),
    root: level[0],
    depth: siblings.length,
  };
}

export async function foldMerkleRoot(
  txid: Uint8Array,
  path: Uint8Array,
): Promise<Uint8Array> {
  if (path.length % 32 !== 0) {
    throw new Error("Merkle path length must be a multiple of 32 bytes");
  }
  let current = txid;
  for (let i = 0; i < path.length; i += 32) {
    current = await sha256d(concatBytes(current, path.slice(i, i + 32)));
  }
  return current;
}
