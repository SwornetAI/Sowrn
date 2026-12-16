#!/usr/bin/env node
// Swornet chain verifier. One file, no dependencies, Node 18 or newer.
//
// Rebuilds a Swornet model from Robinhood Chain alone and checks every byte.
// It never talks to swornet.com: the model id comes from the on-chain
// SeedRegistry, the pieces come from SeedArchive transactions, and each piece
// must hash (sha256) to the value the manifest expects. The manifest must hash
// to the model id the registry holds. A manifest or tokenizer too large for one
// archive piece is stored gzipped and checked after inflating.
//
//   node verify.mjs                          verify the latest registered model
//   node verify.mjs --rpc https://my-node     use your own RPC endpoint
//   node verify.mjs --model <id>              verify one specific version
//   node verify.mjs --out ./swornet-model     also save the verified files
//   node verify.mjs --list                    list every registered version
//   node verify.mjs --from <block>            start the log scan later (faster)
//
// Contracts (read them on https://robinhoodchain.blockscout.com):
//   SeedRegistry 0xc386fae110909ad1174a1e3d753d29345d9bd003
//   SeedArchive  0xb13f23befa8919d4f9235969759670789b96d94e

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

const CHAIN_ID = 4663n;
const REGISTRY = '0xc386fae110909ad1174a1e3d753d29345d9bd003';
const ARCHIVE = '0xb13f23befa8919d4f9235969759670789b96d94e';
const PIECE_PUBLISHED = '0x691dee70c514641f9aae203f9bd20e979e57b8f1c9eb03589add97ec623f520e';
const PUBLISH = '9ca02b41'; // publish(bytes32,uint32,bytes)
const SEL = { count: '0x06661abd', get: '0x9507d39a', publisher: '0x8c72c54e' };
const PIECE_MANIFEST = 0xffffffff;
const PIECE_TOKENIZER = 0xfffffffe;
const LOG_SPAN = 9_000_000;
const INFLATE_LIMIT = 4 << 20;

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);
if (flag('help') || flag('h')) {
  console.log('usage: node verify.mjs [--rpc URL] [--model ID] [--out DIR] [--from BLOCK] [--list]');
  process.exit(0);
}
const RPC = opt('rpc', 'https://rpc.mainnet.chain.robinhood.com');
const FROM = Number(opt('from', 0));
const OUT = opt('out', null);

const strip = (h) => (h.startsWith('0x') ? h.slice(2) : h).toLowerCase();
const hex = (n) => `0x${n.toString(16)}`;
const word = (data, i) => strip(data).slice(i * 64, (i + 1) * 64);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

let rpcId = 0;
async function rpc(method, params = []) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (j.error) throw Object.assign(new Error(`${method}: ${j.error.message}`), { final: true });
      return j.result;
    } catch (e) {
      if (e.final || attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
}
const call = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);

/** SeedRegistry.get(i): { manifest, parent, registeredAt, blockNumber }. */
async function version(i) {
  const r = await call(REGISTRY, `${SEL.get}${i.toString(16).padStart(64, '0')}`);
  // The return value is one dynamic tuple: word 0 is its offset.
  return {
    index: i,
    manifest: word(r, 1),
    parent: word(r, 2),
    registeredAt: Number(BigInt(`0x${word(r, 3)}`)),
    l1Block: Number(BigInt(`0x${word(r, 4)}`)), // block.number on an Orbit chain is the L1 block
  };
}

function decodePublish(input) {
  const d = strip(input);
  // Calldata comes from any sender: refuse anything that is not whole hex words.
  if (!d.startsWith(PUBLISH) || d.length < 8 + 256 || !/^[0-9a-f]*$/.test(d)) return null;
  const a = d.slice(8);
  if (BigInt(`0x${a.slice(128, 192)}`) !== 0x60n) return null;
  const len = Number(BigInt(`0x${a.slice(192, 256)}`));
  if (a.length < 256 + len * 2) return null;
  return { manifest: a.slice(0, 64), index: Number(BigInt(`0x${a.slice(64, 128)}`)), data: Buffer.from(a.slice(256, 256 + len * 2), 'hex') };
}

/** Every PiecePublished log for a model id, by piece index. */
async function scan(id) {
  const found = new Map();
  const toBlock = Number(BigInt(await rpc('eth_blockNumber')));
  for (let lo = FROM; lo <= toBlock; lo += LOG_SPAN) {
    const hi = Math.min(toBlock, lo + LOG_SPAN - 1);
    const logs = await rpc('eth_getLogs', [{ address: ARCHIVE, fromBlock: hex(lo), toBlock: hex(hi), topics: [PIECE_PUBLISHED, `0x${id}`] }]);
    for (const log of logs) {
      const index = Number(BigInt(log.topics[2]));
      if (!found.has(index)) found.set(index, []);
      found.get(index).push({ tx: log.transactionHash, sha: strip(log.topics[3]), block: Number(BigInt(log.blockNumber)) });
    }
  }
  return found;
}

/**
 * The archive is permissionless: anyone can publish a piece under any id.
 * Only a piece whose bytes hash to the expected value is accepted.
 */
async function pick(found, id, index, want, publisher) {
  for (const c of found.get(index) || []) {
    if (c.sha !== want) continue;
    const tx = await rpc('eth_getTransactionByHash', [c.tx]);
    const p = tx && decodePublish(tx.input);
    if (!p || p.manifest !== id || p.index !== index) continue;
    if (strip(tx.to || '') !== strip(ARCHIVE)) continue;
    if (sha256(p.data) === want) return { data: p.data, tx: c.tx, block: c.block };
  }
  // A manifest or tokenizer over the archive's 128 KiB piece limit is stored
  // gzipped, so its on-chain hash is the hash of the gzip bytes. Only pieces
  // the registry's publisher sent are inflated; one must inflate to `want`.
  if (publisher && (index === PIECE_MANIFEST || index === PIECE_TOKENIZER)) {
    for (const c of (found.get(index) || []).filter((x) => x.sha !== want)) {
      const tx = await rpc('eth_getTransactionByHash', [c.tx]);
      if (!tx || strip(tx.from || '') !== strip(publisher) || strip(tx.to || '') !== strip(ARCHIVE)) continue;
      const p = decodePublish(tx.input);
      if (!p || p.manifest !== id || p.index !== index) continue;
      if (p.data[0] !== 0x1f || p.data[1] !== 0x8b) continue;
      let raw;
      try {
        raw = gunzipSync(p.data, { maxOutputLength: INFLATE_LIMIT });
      } catch {
        continue;
      }
      if (sha256(raw) === want) return { data: raw, tx: c.tx, block: c.block, packed: true };
    }
  }
  throw new Error(`piece ${index >>> 0} not found on chain with sha256 ${want}`);
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

async function main() {
  const chain = BigInt(await rpc('eth_chainId'));
  if (chain !== CHAIN_ID) throw new Error(`RPC is on chain ${chain}, expected Robinhood Chain ${CHAIN_ID}`);
  const count = Number(BigInt(await call(REGISTRY, SEL.count)));
  const publisher = `0x${word(await call(REGISTRY, SEL.publisher), 0).slice(24)}`;
  console.log(`rpc        ${RPC}`);
  console.log(`registry   ${REGISTRY}  ${count} versions  publisher ${publisher}`);

  const versions = await pool([...Array(count).keys()], 4, (i) => version(i));
  if (flag('list')) {
    for (const v of versions) console.log(`  #${v.index}  ${v.manifest}  ${new Date(v.registeredAt * 1000).toISOString()}`);
    return;
  }
  const want = opt('model', null);
  const v = want ? versions.find((x) => x.manifest === strip(want)) : versions[versions.length - 1];
  if (!v) throw new Error(`model ${want} is not registered`);
  const id = v.manifest;
  console.log(`model id   ${id}  (registry #${v.index}, ${new Date(v.registeredAt * 1000).toISOString()})`);

  const t0 = Date.now();
  const found = await scan(id);
  const man = await pick(found, id, PIECE_MANIFEST, id, publisher);
  const manifest = JSON.parse(man.data.toString('utf8'));
  console.log(`manifest   ${manifest.name || 'swornet'} ${manifest.version}  sha256 ok${man.packed ? ' (gzip)' : ''}  tx ${man.tx}`);

  const tok = await pick(found, id, PIECE_TOKENIZER, manifest.tokenizer.sha256, publisher);
  console.log(`tokenizer  ${manifest.tokenizer.path}  ${tok.data.length} B  sha256 ok${tok.packed ? ' (gzip)' : ''}`);

  const chunks = manifest.weights.chunks;
  let done = 0;
  const pieces = await pool(chunks, 8, async (c, i) => {
    const p = await pick(found, id, i, c.sha256);
    if (++done % 20 === 0 || done === chunks.length) process.stdout.write(`\rweights    ${done}/${chunks.length} chunks sha256 ok`);
    return p;
  });
  const bytes = pieces.reduce((n, p) => n + p.data.length, 0);
  console.log(`\nverified   ${chunks.length + 2} pieces, ${(bytes / 1e6).toFixed(2)} MB of weights, in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  if (OUT) {
    const root = resolve(OUT);
    const write = async (rel, data) => {
      const path = join(root, rel);
      const inside = relative(root, path);
      if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw new Error(`unsafe path in manifest: ${rel}`);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data);
    };
    await write('manifest.json', man.data);
    await write(manifest.tokenizer.path, tok.data);
    for (let i = 0; i < chunks.length; i++) await write(chunks[i].path, pieces[i].data);
    console.log(`saved      ${root}`);
  }
  console.log('OK: every byte matches the model id registered on Robinhood Chain.');
}

main().catch((e) => {
  console.error(`FAILED: ${e.message}`);
  process.exit(1);
});
