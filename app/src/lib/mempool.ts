import {
  bytesEqual,
  computeIndex0MerklePath,
  foldMerkleRoot,
  hexToBytes,
  meetsTarget,
  parseCoinbaseTx,
  ParsedCoinbase,
  ParsedHeader,
  parseHeader,
  reverseBytes,
  targetFromBits,
} from "./bitcoin";

export interface MempoolBlockSummary {
  id: string;
  height: number;
  version: number;
  timestamp: number;
  tx_count: number;
  bits: number;
  merkle_root: string;
  previousblockhash: string;
}

export interface FetchedProofBundle {
  source: "mempool" | "regtest";
  blockHash: string;
  height: number;
  txCount: number;
  headers: ParsedHeader[];
  packedHeaders: Uint8Array;
  coinbase: ParsedCoinbase;
  merklePath: Uint8Array;
  merkleDepth: number;
  computedMerkleRoot: Uint8Array;
  merkleMatchesHeader: boolean;
  headersLinked: boolean;
  allHeadersMeetPow: boolean;
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return (await res.text()).trim();
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return (await res.json()) as T;
}

export async function fetchRecentBlocks(
  apiBase: string,
): Promise<MempoolBlockSummary[]> {
  const base = apiBase.replace(/\/+$/, "");
  const blocks = await fetchJson<MempoolBlockSummary[]>(`${base}/blocks`);
  return blocks.slice(0, 8);
}

export async function fetchBlockProofFromMempool(
  apiBase: string,
  blockHashOrHeight: string,
  confirmations: number,
  onProgress?: (msg: string) => void,
): Promise<FetchedProofBundle> {
  const base = apiBase.replace(/\/+$/, "");
  const trimmed = blockHashOrHeight.trim();

  let blockHash = trimmed;
  if (/^\d+$/.test(trimmed)) {
    onProgress?.(`Resolving block height ${trimmed}...`);
    blockHash = await fetchText(`${base}/block-height/${trimmed}`);
  }
  if (!/^[0-9a-fA-F]{64}$/.test(blockHash)) {
    throw new Error("Enter a 64-hex Bitcoin blockhash or numeric block height.");
  }

  onProgress?.(`Fetching block metadata for ${blockHash.slice(0, 12)}...`);
  const block = await fetchJson<MempoolBlockSummary>(`${base}/block/${blockHash}`);

  onProgress?.(
    `Fetching ${confirmations + 1} headers (heights ${block.height}..${block.height + confirmations})...`,
  );
  const headerHashes: string[] = [block.id];
  for (let offset = 1; offset <= confirmations; offset++) {
    const childHeight = block.height + offset;
    try {
      const childHash = await fetchText(`${base}/block-height/${childHeight}`);
      headerHashes.push(childHash);
    } catch {
      throw new Error(
        `Block at height ${childHeight} not found yet (need ${confirmations} confirmations after ${block.height}).`,
      );
    }
  }

  const rawHeaders = await Promise.all(
    headerHashes.map(async (h) => hexToBytes(await fetchText(`${base}/block/${h}/header`))),
  );
  const headers = await Promise.all(rawHeaders.map((raw) => parseHeader(raw)));

  onProgress?.(`Fetching ${block.tx_count.toLocaleString()} txids for Merkle proof...`);
  const txidsHex = await fetchJson<string[]>(`${base}/block/${block.id}/txids`);
  if (txidsHex.length === 0) {
    throw new Error("Block has no transactions");
  }

  const coinbaseTxidHex = txidsHex[0];
  onProgress?.(`Fetching raw coinbase tx ${coinbaseTxidHex.slice(0, 12)}...`);
  const coinbaseHex = await fetchText(`${base}/tx/${coinbaseTxidHex}/hex`);
  const coinbase = await parseCoinbaseTx(hexToBytes(coinbaseHex));

  onProgress?.("Building index-0 Merkle path & verifying PoW locally...");
  const internalTxids = txidsHex.map((hex) => reverseBytes(hexToBytes(hex)));
  const { path: merklePath, depth: merkleDepth } =
    await computeIndex0MerklePath(internalTxids);
  const computedMerkleRoot = await foldMerkleRoot(coinbase.txid, merklePath);

  const packedHeaders = new Uint8Array(headers.length * 80);
  headers.forEach((h, idx) => packedHeaders.set(h.raw, idx * 80));

  let headersLinked = true;
  let allHeadersMeetPow = true;
  for (let i = 0; i < headers.length; i++) {
    const target = targetFromBits(headers[i].bits);
    if (!meetsTarget(headers[i].hash, target)) {
      allHeadersMeetPow = false;
    }
    if (i > 0 && !bytesEqual(headers[i].prevBlock, headers[i - 1].hash)) {
      headersLinked = false;
    }
  }

  const merkleMatchesHeader = bytesEqual(
    computedMerkleRoot,
    headers[0].merkleRoot,
  );

  return {
    source: "mempool",
    blockHash: block.id,
    height: block.height,
    txCount: block.tx_count,
    headers,
    packedHeaders,
    coinbase,
    merklePath,
    merkleDepth,
    computedMerkleRoot,
    merkleMatchesHeader,
    headersLinked,
    allHeadersMeetPow,
  };
}
