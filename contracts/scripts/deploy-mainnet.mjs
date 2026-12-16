// Headless deploy: signs locally with DEPLOYER_KEY and broadcasts over JSON-RPC.
//
//   node --use-system-ca scripts/deploy-mainnet.mjs           (Robinhood Chain mainnet)
//   DRY_RUN=1 node --use-system-ca scripts/deploy-mainnet.mjs (checks and estimates only)
//
// The key is read from the DEPLOYER_KEY env var or from DEPLOYER_KEY= in the
// repo's .env. It is never printed or written anywhere. Progress, including a
// signed-but-unconfirmed tx, is saved to dist/deployments/<chainId>.json, so a
// rerun resumes and rebroadcasts the same tx instead of sending a new one.
import { Transaction, addr } from 'micro-eth-signer';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { MAX_PIECE, packPiece, publishData, registerData, registryCreation, strip } from '../../web/deploy-encode.js';

const root = new URL('../../', import.meta.url);
const RPC = process.env.RPC || 'https://rpc.mainnet.chain.robinhood.com';
const CHAIN_ID = BigInt(process.env.CHAIN_ID || 4663);
const EXPECT = (process.env.EXPECT_ADDRESS || '0x0e6be01c4ADd76EF7DE047D02A11995b06f93aAe').toLowerCase();
const MAX_SPEND = BigInt(Math.round(Number(process.env.MAX_SPEND_ETH || '0.005') * 1e18));
const DRY = process.env.DRY_RUN === '1';
const STATE_FILE = new URL(`dist/deployments/${CHAIN_ID}.json`, root);

// ---- rpc ----
let rpcId = 0;
async function rpc(method, params = []) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
      const j = await res.json();
      if (j.error) throw Object.assign(new Error(`${method}: ${j.error.message}`), { rpc: true });
      return j.result;
    } catch (e) {
      if (e.rpc || attempt >= 4) throw e;
      await sleep(1500 * (attempt + 1));
    }
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const big = (h) => BigInt(h);
const eth = (wei) => `${(Number(wei) / 1e18).toFixed(8)} ETH`;

// ---- key ----
async function loadKey() {
  let k = process.env.DEPLOYER_KEY;
  if (!k && existsSync(new URL('.env', root))) {
    const line = (await readFile(new URL('.env', root), 'utf8')).split(/\r?\n/).find((l) => l.startsWith('DEPLOYER_KEY='));
    k = line?.slice('DEPLOYER_KEY='.length).trim().replace(/^["']|["']$/g, '');
  }
  if (!k) throw new Error('DEPLOYER_KEY not set (env var or DEPLOYER_KEY= line in .env).');
  if (!k.startsWith('0x')) k = `0x${k}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error('DEPLOYER_KEY is not a 32-byte hex key.');
  return k;
}

// ---- state ----
async function loadState() {
  if (existsSync(STATE_FILE)) return JSON.parse(await readFile(STATE_FILE, 'utf8'));
  return { chainId: Number(CHAIN_ID), deployer: null, contracts: {}, pieces: {}, txs: [], spentWei: '0', pending: null };
}
async function saveState(s) {
  await mkdir(new URL('dist/deployments/', root), { recursive: true });
  await writeFile(STATE_FILE, `${JSON.stringify(s, null, 2)}\n`);
}

const createAddress = (from, nonce) => {
  const n = BigInt(nonce);
  const nonceRlp = n === 0n ? [0x80] : n < 0x80n ? [Number(n)] : (() => { const b = Buffer.from(n.toString(16).padStart(Math.ceil(n.toString(16).length / 2) * 2, '0'), 'hex'); return [0x80 + b.length, ...b]; })();
  const body = [0x94, ...Buffer.from(strip(from), 'hex'), ...nonceRlp];
  return `0x${Buffer.from(keccak_256(Uint8Array.from([0xc0 + body.length, ...body]))).slice(12).toString('hex')}`;
};

// A manifest or tokenizer over the archive's piece limit is published gzipped.
const pack = async (f) => ({ ...f, ...(await packPiece(f.raw)) });

async function main() {
  const key = await loadKey();
  const from = addr.fromPrivateKey(key).toLowerCase();
  if (from !== EXPECT) throw new Error(`Key belongs to ${from}, expected ${EXPECT}. Refusing to continue.`);
  const chain = big(await rpc('eth_chainId'));
  if (chain !== CHAIN_ID) throw new Error(`RPC chain id ${chain} != expected ${CHAIN_ID}.`);

  const C = JSON.parse(await readFile(new URL('dist/deploy/contracts.json', root), 'utf8'));
  const idx = JSON.parse(await readFile(new URL('dist/models/index.json', root), 'utf8'));
  const entry = idx.models[idx.latest];
  const base = new URL(`dist/${entry.path.slice(0, entry.path.lastIndexOf('/') + 1)}`, root);
  const manifestBytes = await readFile(new URL('manifest.json', base));
  const manifest = JSON.parse(manifestBytes);
  if (createHash('sha256').update(manifestBytes).digest('hex') !== entry.id) throw new Error('index.json id does not match manifest.json sha256.');
  const files = [
    await pack({ index: 0xffffffff, label: 'manifest', raw: manifestBytes }),
    await pack({ index: 0xfffffffe, label: 'tokenizer', raw: await readFile(new URL(manifest.tokenizer.path, base)) }),
    ...(await Promise.all(manifest.weights.chunks.map(async (c, i) => {
      const raw = await readFile(new URL(c.path, base));
      if (raw.length > MAX_PIECE) throw new Error(`chunk ${i} is over the ${MAX_PIECE} byte piece limit`);
      return { index: i, label: `weights ${i}`, raw, bytes: raw };
    }))),
  ];
  for (const [i, c] of manifest.weights.chunks.entries()) {
    if (createHash('sha256').update(files[i + 2].bytes).digest('hex') !== c.sha256) throw new Error(`chunk ${i} sha256 mismatch on disk`);
  }

  const s = await loadState();
  if (s.deployer && s.deployer !== from) throw new Error(`State file belongs to ${s.deployer}.`);
  s.deployer = from;
  const balance = big(await rpc('eth_getBalance', [from, 'latest']));
  console.log(`deployer ${from}  chain ${chain}  balance ${eth(balance)}`);
  console.log(`model ${manifest.version}  id ${entry.id}  ${files.length} pieces  spend cap ${eth(MAX_SPEND)}`);

  async function send(label, to, data) {
    let raw = s.pending?.label === label ? s.pending.raw : null;
    let hash = s.pending?.label === label ? s.pending.hash : null;
    if (!raw) {
      const nonce = big(await rpc('eth_getTransactionCount', [from, 'pending']));
      const block = await rpc('eth_getBlockByNumber', ['latest', false]);
      const baseFee = big(block.baseFeePerGas || '0x0');
      const gasPrice = big(await rpc('eth_gasPrice'));
      const maxFee = (baseFee > gasPrice ? baseFee : gasPrice) * 2n;
      const est = big(await rpc('eth_estimateGas', [{ from, ...(to ? { to } : {}), data }]));
      const gasLimit = (est * 125n) / 100n;
      const worst = gasLimit * maxFee;
      if (big(s.spentWei) + worst > MAX_SPEND) throw new Error(`${label}: worst case ${eth(worst)} would pass spend cap (${eth(big(s.spentWei))} spent).`);
      if (DRY) { console.log(`DRY  ${label.padEnd(18)} est ${est.toLocaleString().padStart(10)} gas  worst ${eth(worst)}`); return null; }
      const tx = Transaction.prepare({ to: to || '0x', value: 0n, data, nonce, chainId: CHAIN_ID, maxFeePerGas: maxFee, maxPriorityFeePerGas: 0n, gasLimit }, false);
      const signed = tx.signBy(key);
      raw = signed.toHex();
      hash = signed.hash.startsWith('0x') ? signed.hash : `0x${signed.hash}`;
      s.pending = { label, hash, raw, nonce: Number(nonce) };
      await saveState(s);
    } else {
      console.log(`${label}: resuming pending ${hash}`);
    }
    // Broadcasting the same signed tx again is harmless (same nonce, same
    // hash), so a timeout just means: wait, and send it again now and then.
    const broadcast = async () => {
      try { await rpc('eth_sendRawTransaction', [raw]); } catch (e) {
        if (/known|already|nonce too low/i.test(e.message)) return;
        if (/deadline|timeout|timed out|temporar|unavailable|503|502/i.test(e.message)) { console.log(`${label}: broadcast ${e.message}, will retry`); return; }
        throw e;
      }
    };
    await broadcast();
    console.log(`${label.padEnd(18)} sent ${hash}`);
    let r = null;
    for (let i = 0; !r; i++) {
      await sleep(1500);
      r = await rpc('eth_getTransactionReceipt', [hash]);
      if (!r && i > 0 && i % 10 === 0) await broadcast();
      if (!r && i === 120) throw new Error(`${label}: no receipt after 3 minutes. Rerun to keep waiting.`);
    }
    const fee = big(r.gasUsed) * big(r.effectiveGasPrice || '0x0');
    s.spentWei = (big(s.spentWei) + fee).toString();
    s.txs.push({ label, modelId: entry.id, hash, block: Number(big(r.blockNumber)), gasUsed: Number(big(r.gasUsed)), feeWei: fee.toString(), contract: r.contractAddress || null });
    s.pending = null;
    await saveState(s);
    if (r.status !== '0x1') throw new Error(`${label} reverted (${hash})`);
    console.log(`${label.padEnd(18)} ok   ${Number(big(r.gasUsed)).toLocaleString().padStart(10)} gas  fee ${eth(fee)}`);
    return r;
  }

  async function deploy(name, data) {
    if (s.contracts[name]) return;
    const nonce = s.pending?.label === `deploy ${name}` ? s.pending.nonce : Number(big(await rpc('eth_getTransactionCount', [from, 'pending'])));
    const r = await send(`deploy ${name}`, null, data);
    if (!r) return;
    const want = createAddress(from, nonce);
    if (r.contractAddress.toLowerCase() !== want) throw new Error(`${name} at ${r.contractAddress}, expected ${want}`);
    s.contracts[name] = r.contractAddress.toLowerCase();
    await saveState(s);
  }

  await deploy('SeedArchive', `0x${strip(C.SeedArchive.bytecode)}`);
  await deploy('ReceiptAnchor', `0x${strip(C.ReceiptAnchor.bytecode)}`);
  await deploy('SeedRegistry', registryCreation(C, from));
  if (DRY && !s.contracts.SeedArchive) {
    const perChunk = big(await rpc('eth_estimateGas', [{ from, to: from, data: publishData(C, entry.id, 0, files[2].bytes) }]));
    console.log(`DRY  publish (approx, as plain calldata) ~${perChunk.toLocaleString()} gas per 64 KB chunk`);
    return;
  }
  for (const f of files) {
    const k = `${entry.id}:${f.index}`;
    if (s.pieces[k]) continue;
    const r = await send(`publish ${f.label}`, s.contracts.SeedArchive, publishData(C, entry.id, f.index, f.bytes));
    if (r) { s.pieces[k] = r.transactionHash; await saveState(s); }
  }
  if (s.registered?.modelId !== entry.id) {
    const uri = `seed-archive://${CHAIN_ID}/${s.contracts.SeedArchive}/0x${entry.id}`;
    // The registry is append-only: a new version's parent must be the current latest.
    const parent = s.registered?.modelId || '0';
    if (manifest.parent && manifest.parent !== parent.replace(/^0x/, '')) throw new Error(`manifest parent ${manifest.parent} is not the registered latest ${parent}`);
    const r = await send('register', s.contracts.SeedRegistry, registerData(C, entry.id, parent, uri));
    if (r) {
      s.history = [...(s.history || []), ...(s.registered ? [s.registered] : [])];
      s.registered = { modelId: entry.id, version: manifest.version, parent: parent === '0' ? null : parent, tx: r.transactionHash, uri };
      await saveState(s);
    }
  }
  if (DRY) return;

  // Read every piece back from chain and check it byte for byte.
  const fromBlock = `0x${Math.min(...s.txs.filter((t) => t.label.startsWith('publish') && (!t.modelId || t.modelId === entry.id)).map((t) => t.block)).toString(16)}`;
  const logs = await rpc('eth_getLogs', [{ address: s.contracts.SeedArchive, fromBlock, toBlock: 'latest', topics: [C.SeedArchive.events.PiecePublished, `0x${entry.id}`] }]);
  const seen = new Set();
  for (const log of logs) {
    const tx = await rpc('eth_getTransactionByHash', [log.transactionHash]);
    const d = strip(tx.input).slice(8);
    const index = Number(BigInt(`0x${d.slice(64, 128)}`));
    const len = Number(BigInt(`0x${d.slice(192, 256)}`));
    const bytes = Buffer.from(d.slice(256, 256 + len * 2), 'hex');
    const f = files.find((x) => x.index === index);
    const got = f?.packed ? gunzipSync(bytes, { maxOutputLength: f.raw.length + 1 }) : bytes;
    if (!f || !got.equals(f.raw) || `0x${createHash('sha256').update(bytes).digest('hex')}` !== log.topics[3]) throw new Error(`piece ${index} mismatch on chain`);
    seen.add(index);
  }
  const reg = await rpc('eth_call', [{ to: s.contracts.SeedRegistry, data: `${C.SeedRegistry.selectors.isRegistered}${entry.id}` }, 'latest']);
  const pub = await rpc('eth_call', [{ to: s.contracts.SeedRegistry, data: C.SeedRegistry.selectors.publisher }, 'latest']);
  s.verified = { pieces: seen.size, of: files.length, registered: BigInt(reg) === 1n, publisher: `0x${strip(pub).slice(24)}` };
  await saveState(s);
  console.log(`\nverified on chain: ${seen.size}/${files.length} pieces, registered ${s.verified.registered}, publisher ${s.verified.publisher}`);
  console.log(`total spent ${eth(big(s.spentWei))} over ${s.txs.length} txs`);
  console.log(JSON.stringify(s.contracts, null, 2));
}

main().catch((e) => { console.error(`\nSTOPPED: ${e.message}`); process.exit(1); });
