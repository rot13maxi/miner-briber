import { PublicKey } from "@solana/web3.js";
import {
  bytesEqual,
  COMMITMENT_PREFIX,
  concatBytes,
  foldMerkleRoot,
  meetsTarget,
  parseCoinbaseTx,
  parseHeader,
  sha256d,
  targetFromBits,
} from "./bitcoin";
import { FetchedProofBundle } from "./mempool";

function encodeBip34Height(height: number): Uint8Array {
  const bytes: number[] = [];
  let v = height;
  while (v > 0) {
    bytes.push(v & 0xff);
    v = Math.floor(v / 256);
  }
  if (bytes.length === 0) bytes.push(0);
  if ((bytes[bytes.length - 1] & 0x80) !== 0) bytes.push(0);
  return new Uint8Array([bytes.length, ...bytes]);
}

function buildHeaderBytes(params: {
  version: number;
  prevBlock: Uint8Array;
  merkleRoot: Uint8Array;
  time: number;
  bits: number;
  nonce: number;
}): Uint8Array {
  const buf = new Uint8Array(80);
  const view = new DataView(buf.buffer);
  view.setInt32(0, params.version, true);
  buf.set(params.prevBlock, 4);
  buf.set(params.merkleRoot, 36);
  view.setUint32(68, params.time, true);
  view.setUint32(72, params.bits, true);
  view.setUint32(76, params.nonce, true);
  return buf;
}

async function mineRegtestHeader(
  header: Uint8Array,
  bits: number,
): Promise<Uint8Array> {
  const target = targetFromBits(bits);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  for (let nonce = 0; nonce < 1_000_000; nonce++) {
    view.setUint32(76, nonce, true);
    const hash = await sha256d(header);
    if (meetsTarget(hash, target)) {
      return header.slice();
    }
  }
  throw new Error("Could not find valid regtest nonce");
}

/**
 * Mines a valid synthetic regtest block + N descendants in the browser using
 * WebCrypto SHA-256 so users can test end-to-end redemption against localnet.
 */
export async function mineSyntheticRegtestBundle(params: {
  height: number;
  recipient: PublicKey;
  bip9Bit: number;
  confirmations: number;
  bits?: number;
  scriptType?: "P2WPKH" | "P2TR";
}): Promise<FetchedProofBundle> {
  const bits = params.bits ?? 0x207fffff;
  const payoutScript =
    params.scriptType === "P2TR"
      ? concatBytes(new Uint8Array([0x51, 0x20]), new Uint8Array(32).fill(0x33))
      : concatBytes(new Uint8Array([0x00, 0x14]), new Uint8Array(20).fill(0x11));

  const scriptSig = concatBytes(
    encodeBip34Height(params.height),
    COMMITMENT_PREFIX,
    params.recipient.toBytes(),
  );

  const version = new Uint8Array([1, 0, 0, 0]);
  const value = new Uint8Array(8);
  new DataView(value.buffer).setBigUint64(0, 50_0000_0000n, true);

  const coinbaseRaw = concatBytes(
    version,
    new Uint8Array([0x01]),
    new Uint8Array(32),
    new Uint8Array([0xff, 0xff, 0xff, 0xff]),
    new Uint8Array([scriptSig.length]),
    scriptSig,
    new Uint8Array([0xff, 0xff, 0xff, 0xff]),
    new Uint8Array([0x01]),
    value,
    new Uint8Array([payoutScript.length]),
    payoutScript,
    new Uint8Array(4),
  );

  const coinbase = await parseCoinbaseTx(coinbaseRaw);
  const merklePath = new Uint8Array(0);
  const computedMerkleRoot = await foldMerkleRoot(coinbase.txid, merklePath);

  const versionWithBit = (0x20000000 | (1 << params.bip9Bit)) >>> 0;
  const firstRaw = await mineRegtestHeader(
    buildHeaderBytes({
      version: versionWithBit,
      prevBlock: new Uint8Array(32),
      merkleRoot: coinbase.txid,
      time: 1_700_000_000,
      bits,
      nonce: 0,
    }),
    bits,
  );
  const firstParsed = await parseHeader(firstRaw);
  const headers = [firstParsed];
  let prevHash = firstParsed.hash;

  for (let i = 1; i <= params.confirmations; i++) {
    const childRaw = await mineRegtestHeader(
      buildHeaderBytes({
        version: 0x20000000,
        prevBlock: prevHash,
        merkleRoot: new Uint8Array(32),
        time: 1_700_000_000 + i * 600,
        bits,
        nonce: 0,
      }),
      bits,
    );
    const childParsed = await parseHeader(childRaw);
    headers.push(childParsed);
    prevHash = childParsed.hash;
  }

  const packedHeaders = new Uint8Array(headers.length * 80);
  headers.forEach((h, idx) => packedHeaders.set(h.raw, idx * 80));

  return {
    source: "regtest",
    blockHash: firstParsed.displayHash,
    height: params.height,
    txCount: 1,
    headers,
    packedHeaders,
    coinbase,
    merklePath,
    merkleDepth: 0,
    computedMerkleRoot,
    merkleMatchesHeader: bytesEqual(computedMerkleRoot, firstParsed.merkleRoot),
    headersLinked: true,
    allHeadersMeetPow: true,
  };
}
