// Full deploy rehearsal on Hardhat's in-process EVM, using the exact encoders
// the operator page uses. Reads every piece back from calldata, then loads the
// whole release through the same chain reader the site uses, and prints the
// gas each step used.
import { network } from 'hardhat';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { packPiece, publishData, registerData, registryCreation, strip } from '../../web/deploy-encode.js';
import { chainSource } from '../../engine/chain.js';
import { loadModel } from '../../engine/loader.js';

const root = new URL('../../', import.meta.url);
const C = JSON.parse(await readFile(new URL('dist/deploy/contracts.json', root), 'utf8'));
const idx = JSON.parse(await readFile(new URL('dist/models/index.json', root), 'utf8'));
const entry = idx.models[idx.latest];
const base = new URL(`dist/${entry.path.slice(0, entry.path.lastIndexOf('/') + 1)}`, root);
const manifestBytes = await readFile(new URL('manifest.json', base));
const manifest = JSON.parse(manifestBytes);
const files = [
  { index: 0xffffffff, ...(await packPiece(manifestBytes)) },
  { index: 0xfffffffe, ...(await packPiece(await readFile(new URL(manifest.tokenizer.path, base)))) },
  ...(await Promise.all(manifest.weights.chunks.map(async (c, i) => ({ index: i, bytes: await readFile(new URL(c.path, base)) })))),
];

const { provider } = await network.create();
const req = (method, params = []) => provider.request({ method, params });
const [from] = await req('eth_accounts');
let total = 0n;
async function send(data, to, label) {
  const tx = { from, data, gas: '0xf42400' };
  if (to) tx.to = to;
  const hash = await req('eth_sendTransaction', [tx]);
  const r = await req('eth_getTransactionReceipt', [hash]);
  if (r.status !== '0x1') throw new Error(`${label} reverted`);
  total += BigInt(r.gasUsed);
  console.log(`${label.padEnd(24)} ${BigInt(r.gasUsed).toLocaleString().padStart(12)} gas`);
  return r;
}

const archive = (await send(`0x${strip(C.SeedArchive.bytecode)}`, null, 'deploy SeedArchive')).contractAddress;
await send(`0x${strip(C.ReceiptAnchor.bytecode)}`, null, 'deploy ReceiptAnchor');
const registry = (await send(registryCreation(C, from), null, 'deploy SeedRegistry')).contractAddress;
for (const f of files) await send(publishData(C, entry.id, f.index, f.bytes), archive, `publish ${f.index}`);
await send(registerData(C, entry.id, '0', `seed-archive://4663/${archive}/0x${entry.id}`), registry, 'register');

// Read back: logs by manifest topic, then calldata of each tx.
const logs = await req('eth_getLogs', [{ address: archive, fromBlock: '0x0', toBlock: 'latest', topics: [C.SeedArchive.events.PiecePublished, `0x${entry.id}`] }]);
let ok = 0;
for (const log of logs) {
  const tx = await req('eth_getTransactionByHash', [log.transactionHash]);
  const d = strip(tx.input).slice(8);
  const index = Number(BigInt(`0x${d.slice(64, 128)}`));
  const len = Number(BigInt(`0x${d.slice(192, 256)}`));
  const bytes = Buffer.from(d.slice(256, 256 + len * 2), 'hex');
  const want = files.find((f) => f.index === index).bytes;
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (!bytes.equals(Buffer.from(want)) || `0x${sha}` !== log.topics[3]) throw new Error(`piece ${index} mismatch`);
  ok++;
}
const call = async (sel, args = '') => req('eth_call', [{ to: registry, data: `${sel}${args}` }, 'latest']);
const registered = await call(C.SeedRegistry.selectors.isRegistered, entry.id);
const pub = await call(C.SeedRegistry.selectors.publisher);
const latest = Number(BigInt(await req('eth_blockNumber')));
const src = chainSource({ rpc: req, archive, modelId: entry.id, fromBlock: 0, toBlock: latest, publisher: from });
const loaded = await loadModel(src, src.manifestPath);
const packed = files.filter((f) => f.packed).length;
console.log(`\npieces verified from calldata: ${ok}/${files.length} (${packed} gzipped)`);
console.log(`chain reader loaded model id: ${loaded.modelId === entry.id}`);
console.log(`registry.isRegistered(model id): ${BigInt(registered) === 1n}`);
console.log(`registry.publisher == deployer: ${strip(pub).slice(24).toLowerCase() === strip(from).toLowerCase()}`);
console.log(`total gas: ${total.toLocaleString()}`);
