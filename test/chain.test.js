// Chain source: picks the honest piece even when the permissionless archive
// also holds forged pieces under the same manifest id and index, including
// for a manifest or tokenizer stored gzipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { chainSource, decodePublish, PIECE_MANIFEST, PIECE_TOKENIZER } from '../engine/chain.js';
import { loadModel } from '../engine/loader.js';
import { sha256 } from '../engine/sha256.js';
import { MAX_PIECE, packPiece, publishData } from '../web/deploy-encode.js';

const root = new URL('../', import.meta.url);
const C = JSON.parse(await readFile(new URL('dist/deploy/contracts.json', root), 'utf8'));
const idx = JSON.parse(await readFile(new URL('dist/models/index.json', root), 'utf8'));
const entry = idx.models[idx.latest];
const base = new URL(`dist/${entry.path.slice(0, entry.path.lastIndexOf('/') + 1)}`, root);
const manifestBytes = new Uint8Array(await readFile(new URL('manifest.json', base)));
const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
const pieces = [
  [PIECE_MANIFEST, manifestBytes],
  [PIECE_TOKENIZER, new Uint8Array(await readFile(new URL(manifest.tokenizer.path, base)))],
  ...(await Promise.all(manifest.weights.chunks.map(async (c, i) => [i, new Uint8Array(await readFile(new URL(c.path, base)))]))),
];
const ARCHIVE = '0x00000000000000000000000000000000000000aa';
const PUBLISHER = '0x00000000000000000000000000000000000000b0';
const OTHER = '0x00000000000000000000000000000000000000c0';
const topic = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;

const isMeta = (index) => index === PIECE_MANIFEST || index === PIECE_TOKENIZER;

function fakeChain({ forge = false, forgeTopic = false, bomb = false, junk = 0 } = {}) {
  const txs = new Map();
  const logs = [];
  const add = (index, bytes, claimedSha, from = OTHER) => {
    const hash = `0x${(txs.size + 1).toString(16).padStart(64, '0')}`;
    txs.set(hash, { from, to: ARCHIVE, input: publishData(C, entry.id, index, bytes) });
    logs.push({ transactionHash: hash, topics: [C.SeedArchive.events.PiecePublished, `0x${entry.id}`, topic(index), `0x${claimedSha ?? sha256(bytes)}`] });
  };
  for (const [index, bytes, stored] of pieces) {
    if (forge) add(index, bytes.map((b) => b ^ 0xff)); // forged piece, published first
    if (forge && isMeta(index)) add(index, new Uint8Array(gzipSync(bytes.map((b) => b ^ 0xff)))); // forged gzip piece
    if (bomb && isMeta(index)) add(index, new Uint8Array(gzipSync(new Uint8Array(64 << 20))), undefined, PUBLISHER); // inflates to 64 MiB
    for (let j = 0; j < junk && isMeta(index); j++) add(index, new Uint8Array(gzipSync(new Uint8Array([j])))); // spam from others
    if (forgeTopic) add(index, bytes.map((b) => b ^ 0x0f), sha256(bytes)); // log lies about the hash
    add(index, stored, undefined, PUBLISHER);
  }
  return async (method, params) => {
    if (method === 'eth_getLogs') return logs.filter((l) => l.topics[1] === params[0].topics[1]);
    if (method === 'eth_getTransactionByHash') return txs.get(params[0]) ?? null;
    throw new Error(`unexpected ${method}`);
  };
}

test('decodePublish round-trips the deploy encoder', () => {
  const data = new Uint8Array([1, 2, 3, 250]);
  const p = decodePublish(publishData(C, entry.id, 7, data));
  assert.equal(p.manifest, entry.id);
  assert.equal(p.index, 7);
  assert.deepEqual([...p.data], [...data]);
  assert.equal(decodePublish('0xdeadbeef'), null);
});

for (const p of pieces) p.push(isMeta(p[0]) ? (await packPiece(p[1])).bytes : p[1]);

test('oversized manifest and tokenizer are stored gzipped, within the piece limit', () => {
  for (const [index, bytes, stored] of pieces.filter(([i]) => isMeta(i))) {
    assert.ok(stored.length <= MAX_PIECE, `piece ${index >>> 0} is ${stored.length} bytes`);
    assert.equal(stored !== bytes, bytes.length > MAX_PIECE);
  }
});

for (const [name, opts] of [['honest chain', {}], ['forged pieces first', { forge: true }], ['logs lying about hashes', { forgeTopic: true }], ['gzip bomb first', { bomb: true }], ['40 junk gzip pieces first', { junk: 40 }]]) {
  test(`chainSource loads the release: ${name}`, async () => {
    const src = chainSource({ rpc: fakeChain(opts), archive: ARCHIVE, modelId: entry.id, fromBlock: 1, toBlock: 10, publisher: PUBLISHER });
    const loaded = await loadModel(src, src.manifestPath);
    assert.equal(loaded.modelId, entry.id);
  });
}

test('chainSource refuses a model id with no matching manifest', async () => {
  const src = chainSource({ rpc: fakeChain(), archive: ARCHIVE, modelId: 'ab'.repeat(32), fromBlock: 1, toBlock: 10 });
  await assert.rejects(() => loadModel(src, src.manifestPath), /not found on chain/);
});

test('chainSource inflates a gzipped manifest only from the publisher', async () => {
  const src = chainSource({ rpc: fakeChain(), archive: ARCHIVE, modelId: entry.id, fromBlock: 1, toBlock: 10, publisher: OTHER });
  await assert.rejects(() => loadModel(src, src.manifestPath), /not found on chain/);
});
