import { createHash } from "crypto";
import { PublicKey } from "@solana/web3.js";

export function sha256d(data: Buffer): Buffer {
  const first = createHash("sha256").update(data).digest();
  return createHash("sha256").update(first).digest();
}

export function targetFromBits(bits: number): Buffer {
  const exponent = bits >>> 24;
  const mantissa = bits & 0x007fffff;
  const target = Buffer.alloc(32);
  const offset = exponent - 3;
  target[offset] = mantissa & 0xff;
  target[offset + 1] = (mantissa >>> 8) & 0xff;
  target[offset + 2] = (mantissa >>> 16) & 0xff;
  return target;
}

export function meetsTarget(hash: Buffer, target: Buffer): boolean {
  for (let i = 31; i >= 0; i--) {
    if (hash[i] < target[i]) return true;
    if (hash[i] > target[i]) return false;
  }
  return true;
}

export function bip34Height(height: number): Buffer {
  const bytes: number[] = [];
  let value = height;
  while (value > 0) {
    bytes.push(value & 0xff);
    value = Math.floor(value / 256);
  }
  if (bytes.length === 0) bytes.push(0);
  if (bytes[bytes.length - 1] & 0x80) bytes.push(0);
  return Buffer.concat([Buffer.from([bytes.length]), Buffer.from(bytes)]);
}

export const RECIPIENT_COMMITMENT_PREFIX = Buffer.from([0x4d, 0x42, 0x20]);

export interface CoinbaseOutput {
  value: bigint;
  script: Buffer;
}

function encodeVarInt(value: number): Buffer {
  if (value < 0xfd) {
    return Buffer.from([value]);
  }
  if (value <= 0xffff) {
    const buf = Buffer.alloc(3);
    buf[0] = 0xfd;
    buf.writeUInt16LE(value, 1);
    return buf;
  }
  const buf = Buffer.alloc(5);
  buf[0] = 0xfe;
  buf.writeUInt32LE(value, 1);
  return buf;
}

export function buildCoinbaseRaw(
  height: number,
  extraScriptSig: Buffer,
  payoutScript: Buffer,
  valueSatoshis: bigint = 50_0000_0000n,
  extraOutputs: CoinbaseOutput[] = [],
): Buffer {
  const scriptSig = Buffer.concat([bip34Height(height), extraScriptSig]);

  const version = Buffer.alloc(4);
  version.writeUInt32LE(1, 0);

  const outputs: CoinbaseOutput[] = [
    { value: valueSatoshis, script: payoutScript },
    ...extraOutputs,
  ];
  const encodedOutputs = outputs.map((output) => {
    const value = Buffer.alloc(8);
    value.writeBigUInt64LE(output.value, 0);
    return Buffer.concat([value, encodeVarInt(output.script.length), output.script]);
  });

  return Buffer.concat([
    version,
    Buffer.from([0x01]),
    Buffer.alloc(32),
    Buffer.from([0xff, 0xff, 0xff, 0xff]),
    encodeVarInt(scriptSig.length),
    scriptSig,
    Buffer.from([0xff, 0xff, 0xff, 0xff]),
    encodeVarInt(outputs.length),
    ...encodedOutputs,
    Buffer.alloc(4),
  ]);
}

export function buildCoinbase(
  height: number,
  recipient: PublicKey,
  payoutScript: Buffer,
  valueSatoshis: bigint = 50_0000_0000n,
  extraOutputs: CoinbaseOutput[] = [],
): Buffer {
  const commitment = Buffer.concat([
    RECIPIENT_COMMITMENT_PREFIX,
    recipient.toBuffer(),
  ]);
  return buildCoinbaseRaw(
    height,
    commitment,
    payoutScript,
    valueSatoshis,
    extraOutputs,
  );
}

export function computeMerklePath(txids: Buffer[]): {
  root: Buffer;
  path: Buffer;
} {
  if (txids.length === 0) {
    throw new Error("txids must be non-empty");
  }
  let level = txids.map((txid) => Buffer.from(txid));
  const siblings: Buffer[] = [];

  while (level.length > 1) {
    if (level.length % 2 === 1) {
      level.push(Buffer.from(level[level.length - 1]));
    }
    siblings.push(level[1]);
    const nextLevel: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      nextLevel.push(sha256d(Buffer.concat([level[i], level[i + 1]])));
    }
    level = nextLevel;
  }

  return {
    root: level[0],
    path: Buffer.concat(siblings),
  };
}

export function p2wpkhScript(hash160: Buffer): Buffer {
  if (hash160.length !== 20) throw new Error("hash160 must be 20 bytes");
  return Buffer.concat([Buffer.from([0x00, 0x14]), hash160]);
}

export function p2trScript(outputKey: Buffer): Buffer {
  if (outputKey.length !== 32) throw new Error("output key must be 32 bytes");
  return Buffer.concat([Buffer.from([0x51, 0x20]), outputKey]);
}

export function buildHeader(params: {
  version: number;
  prevBlock: Buffer;
  merkleRoot: Buffer;
  time: number;
  bits: number;
  nonce: number;
}): Buffer {
  const header = Buffer.alloc(80);
  header.writeInt32LE(params.version, 0);
  params.prevBlock.copy(header, 4);
  params.merkleRoot.copy(header, 36);
  header.writeUInt32LE(params.time, 68);
  header.writeUInt32LE(params.bits, 72);
  header.writeUInt32LE(params.nonce, 76);
  return header;
}

export function mineHeader(header: Buffer, bits: number): Buffer {
  const target = targetFromBits(bits);
  for (let nonce = 0; nonce < 0xffffffff; nonce++) {
    header.writeUInt32LE(nonce, 76);
    if (meetsTarget(sha256d(header), target)) return Buffer.from(header);
  }
  throw new Error("no valid nonce found");
}

export interface RegtestFixture {
  height: number;
  headers: Buffer;
  coinbaseTx: Buffer;
  merklePath: Buffer;
  payoutScript: Buffer;
  recipient: PublicKey;
  blockHash: Buffer;
}

export interface RegtestFixtureOptions {
  extraTxCount?: number;
  merkleDepth?: number;
  extraOutputs?: CoinbaseOutput[];
  breakPrevBlockAt?: number;
  overrideBitsAt?: { index: number; bits: number };
  overrideCoinbaseHeight?: number;
  overrideMerklePath?: Buffer;
  overrideMerkleRoot?: Buffer;
}

export function makeRegtestFixture(
  height: number,
  recipient: PublicKey,
  payoutScript: Buffer,
  bits: number,
  versionWithBit: number,
  confirmations: number,
  options: RegtestFixtureOptions = {},
): RegtestFixture {
  const coinbaseHeight = options.overrideCoinbaseHeight ?? height;
  const coinbaseTx = buildCoinbase(
    coinbaseHeight,
    recipient,
    payoutScript,
    50_0000_0000n,
    options.extraOutputs ?? [],
  );
  const txid = sha256d(coinbaseTx);

  let computedRoot: Buffer;
  let computedPath: Buffer;
  if (options.merkleDepth !== undefined) {
    const siblings: Buffer[] = [];
    let current = txid;
    for (let level = 0; level < options.merkleDepth; level++) {
      const seed = Buffer.alloc(36);
      seed.writeUInt32LE(height, 0);
      seed.writeUInt32LE(level + 1, 4);
      const sibling = sha256d(seed);
      siblings.push(sibling);
      current = sha256d(Buffer.concat([current, sibling]));
    }
    computedRoot = current;
    computedPath = Buffer.concat(siblings);
  } else {
    const txids: Buffer[] = [txid];
    const extraTxCount = options.extraTxCount ?? 0;
    for (let i = 0; i < extraTxCount; i++) {
      const seed = Buffer.alloc(36);
      seed.writeUInt32LE(height, 0);
      seed.writeUInt32LE(i + 1, 4);
      txids.push(sha256d(seed));
    }
    const merkle = computeMerklePath(txids);
    computedRoot = merkle.root;
    computedPath = merkle.path;
  }
  const merkleRoot = options.overrideMerkleRoot ?? computedRoot;
  const merklePath = options.overrideMerklePath ?? computedPath;

  const firstBits =
    options.overrideBitsAt?.index === 0 ? options.overrideBitsAt.bits : bits;
  const first = mineHeader(
    buildHeader({
      version: versionWithBit,
      prevBlock: Buffer.alloc(32),
      merkleRoot,
      time: 1_700_000_000,
      bits: firstBits,
      nonce: 0,
    }),
    firstBits,
  );
  const headers = [first];
  const firstHash = sha256d(first);
  let previousHash = firstHash;

  for (let index = 1; index <= confirmations; index++) {
    const prevBlock =
      options.breakPrevBlockAt === index
        ? Buffer.alloc(32, 0xaa)
        : previousHash;
    const headerBits =
      options.overrideBitsAt?.index === index
        ? options.overrideBitsAt.bits
        : bits;
    const descendant = mineHeader(
      buildHeader({
        version: 0x20000000,
        prevBlock,
        merkleRoot: Buffer.alloc(32),
        time: 1_700_000_000 + index * 600,
        bits: headerBits,
        nonce: 0,
      }),
      headerBits,
    );
    headers.push(descendant);
    previousHash = sha256d(descendant);
  }

  return {
    height,
    headers: Buffer.concat(headers),
    coinbaseTx,
    merklePath,
    payoutScript,
    recipient,
    blockHash: firstHash,
  };
}

export function makeOversizedRegtestFixture(
  height: number,
  recipient: PublicKey,
  payoutScript: Buffer,
  bits: number,
  versionWithBit: number,
  confirmations: number,
  merkleDepth: number = 20,
): RegtestFixture {
  const extraOutputs: CoinbaseOutput[] = [];
  for (let i = 0; i < 7; i++) {
    // 76-byte OP_RETURN output script (OP_RETURN + OP_PUSHDATA1 + 73 bytes)
    const payload = Buffer.alloc(73, 0x40 + i);
    const script = Buffer.concat([Buffer.from([0x6a, 0x4c, 73]), payload]);
    extraOutputs.push({ value: 0n, script });
  }
  return makeRegtestFixture(
    height,
    recipient,
    payoutScript,
    bits,
    versionWithBit,
    confirmations,
    {
      extraOutputs,
      merkleDepth,
    },
  );
}
