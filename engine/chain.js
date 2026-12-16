// Read a Seed release straight from chain. SeedArchive is permissionless, so
// anyone can publish a piece under any manifest id. This source never trusts
// a piece for being there: it picks the one whose on-chain sha256 (computed by
// the contract, emitted as a topic) matches the hash the manifest expects, and
// re-hashes the calldata it fetched. The manifest itself must hash to the
// model id. Runs in browsers, workers and Node.

import { sha256 } from './sha256.js';
import { strip0x } from './hex.js';

export const PIECE_MANIFEST = 0xffffffff;
export const PIECE_TOKENIZER = 0xfffffffe;
const PUBLISH = '9ca02b41'; // publish(bytes32,uint32,bytes)
const PIECE_PUBLISHED = '0x691dee70c514641f9aae203f9bd20e979e57b8f1c9eb03589add97ec623f520e';
const MAX_LOG_SPAN = 9_000_000;
const INFLATE_LIMIT = 4 << 20;

const strip = (h) => strip0x(h).toLowerCase();
const hex = (n) => `0x${n.toString(16)}`;

/** Inflate gzip bytes, refusing output past `limit` bytes. */
async function gunzip(bytes, limit) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error(`gzip piece inflates past ${limit} bytes`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function rpcClient(url) {
  if (!/^https?:\/\//.test(String(url))) throw new Error('RPC URL must start with http:// or https://');
  let id = 0;
  return async (method, params = []) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
        if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
        const j = await res.json();
        if (j.error) throw Object.assign(new Error(`${method}: ${j.error.message}`), { final: true });
        return j.result;
      } catch (e) {
        if (e.final || attempt >= 3) throw e;
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
  };
}

function hexToBytes(h) {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
}

/** Decode publish(bytes32 manifest, uint32 index, bytes data) calldata. */
export function decodePublish(input) {
  const d = strip(input);
  // Calldata comes from any sender: refuse anything that is not whole hex words.
  if (!d.startsWith(PUBLISH) || d.length < 8 + 256 || !/^[0-9a-f]*$/.test(d)) return null;
  const a = d.slice(8);
  if (BigInt(`0x${a.slice(128, 192)}`) !== 0x60n) return null;
  const len = Number(BigInt(`0x${a.slice(192, 256)}`));
  if (a.length < 256 + len * 2) return null;
  return { manifest: a.slice(0, 64), index: Number(BigInt(`0x${a.slice(64, 128)}`)), data: hexToBytes(a.slice(256, 256 + len * 2)) };
}

/**
 * A loader source backed by chain. `model` is { fromBlock, toBlock } from
 * dist/chain.json; `publisher` is the registry's publisher, needed only for a
 * gzipped manifest or tokenizer. Path names match the manifest:
 * 'manifest.json', the tokenizer path and the chunk paths.
 */
export function chainSource({ rpc, archive, modelId, fromBlock, toBlock, publisher }) {
  const call = typeof rpc === 'function' ? rpc : rpcClient(rpc);
  const id = strip(modelId);
  const from = publisher ? strip(publisher) : null;
  let candidates = null;
  let manifest = null;

  // One scan, shared: pieces may be fetched in parallel.
  function scan() {
    return (candidates ||= scanLogs());
  }
  async function scanLogs() {
    const found = new Map();
    for (let from = fromBlock; from <= toBlock; from += MAX_LOG_SPAN) {
      const to = Math.min(toBlock, from + MAX_LOG_SPAN - 1);
      const logs = await call('eth_getLogs', [{ address: archive, fromBlock: hex(from), toBlock: hex(to), topics: [PIECE_PUBLISHED, `0x${id}`] }]);
      for (const log of logs) {
        const index = Number(BigInt(log.topics[2]));
        const list = found.get(index) || [];
        list.push({ tx: log.transactionHash, sha: strip(log.topics[3]) });
        found.set(index, list);
      }
    }
    return found;
  }

  async function fetchPiece(c, index, sender) {
    const tx = await call('eth_getTransactionByHash', [c.tx]);
    if (!tx || (sender && strip(tx.from || '') !== sender)) return null;
    const p = decodePublish(tx.input);
    return p && p.manifest === id && p.index === index ? p.data : null;
  }

  async function pick(index, wantSha) {
    const list = (await scan()).get(index) || [];
    for (const c of list) {
      if (c.sha !== wantSha) continue;
      const data = await fetchPiece(c, index);
      if (data && sha256(data) === wantSha) return data;
    }
    // A manifest or tokenizer over the archive's 128 KiB piece limit is stored
    // gzipped, so its on-chain hash is the hash of the gzip bytes. Only pieces
    // the publisher sent are inflated; one must inflate to wantSha.
    if (from && (index === PIECE_MANIFEST || index === PIECE_TOKENIZER)) {
      for (const c of list.filter((x) => x.sha !== wantSha)) {
        const data = await fetchPiece(c, index, from);
        if (!data || data[0] !== 0x1f || data[1] !== 0x8b) continue;
        const raw = await gunzip(data, INFLATE_LIMIT).catch(() => null);
        if (raw && sha256(raw) === wantSha) return raw;
      }
    }
    throw new Error(`piece ${index >>> 0} not found on chain with the expected hash`);
  }

  return {
    manifestPath: 'manifest.json',
    async get(path) {
      if (path === 'manifest.json') {
        const bytes = await pick(PIECE_MANIFEST, id);
        manifest = JSON.parse(new TextDecoder().decode(bytes));
        return bytes;
      }
      if (!manifest) throw new Error('load manifest.json first');
      if (path === manifest.tokenizer.path) return pick(PIECE_TOKENIZER, manifest.tokenizer.sha256);
      const i = manifest.weights.chunks.findIndex((c) => c.path === path);
      if (i >= 0) return pick(i, manifest.weights.chunks[i].sha256);
      throw new Error(`unknown piece ${path}`);
    },
  };
}

/** Registry facts for a model id: is it registered, and by which publisher. */
export async function registryStatus({ rpc, registry, modelId }) {
  const call = typeof rpc === 'function' ? rpc : rpcClient(rpc);
  const [reg, count, pub] = await Promise.all([
    call('eth_call', [{ to: registry, data: `0x27258b22${strip(modelId).padStart(64, '0')}` }, 'latest']),
    call('eth_call', [{ to: registry, data: '0x06661abd' }, 'latest']),
    call('eth_call', [{ to: registry, data: '0x8c72c54e' }, 'latest']),
  ]);
  return { registered: BigInt(reg) === 1n, versions: Number(BigInt(count)), publisher: `0x${strip(pub).slice(24)}` };
}

/** ReceiptAnchor.anchoredAt(commitment): unix seconds of the first anchor, or 0. */
export async function anchoredAt({ rpc, anchor, commitment }) {
  const call = typeof rpc === 'function' ? rpc : rpcClient(rpc);
  const r = await call('eth_call', [{ to: anchor, data: `0x9591a610${strip(commitment).padStart(64, '0')}` }, 'latest']);
  return Number(BigInt(r));
}

/** Calldata for ReceiptAnchor.anchor(bytes32 commitment). */
export const anchorCalldata = (commitment) => `0xeecdf927${strip(commitment).padStart(64, '0')}`;
