// Operator deploy for Robinhood Chain mainnet, through the browser wallet.
// State is kept in localStorage so a closed tab or a failed tx can resume.

import { strip, publishData, registerData, registryCreation } from './deploy-encode.js';
import { $, el } from './util.js';

const CHAIN_ID = 4663;
const CHAIN_HEX = '0x1237';
const MANIFEST_INDEX = 0xffffffff;
const TOKENIZER_INDEX = 0xfffffffe;
const KEY = 'seed.deploy.4663';

const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } };
let state = { chainId: CHAIN_ID, contracts: {}, pieces: {}, txs: [], spentWei: '0', ...load() };
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* ignore */ } };

let account = null;
let C = null; // contracts.json
let release = null; // { manifestText, manifest, modelId, files: [{index, bytes}] }

// ---- wallet ----
const eth = () => window.ethereum;
const req = (method, params = []) => eth().request({ method, params });

function log(msg, tx) {
  const li = el('li', { textContent: msg });
  if (tx) li.append(' ', el('code', { textContent: tx }));
  $('log').prepend(li);
}

async function ensureChain() {
  const id = await req('eth_chainId');
  if (parseInt(id, 16) === CHAIN_ID) return;
  try {
    await req('wallet_switchEthereumChain', [{ chainId: CHAIN_HEX }]);
  } catch (e) {
    if (e.code !== 4902) throw e;
    await req('wallet_addEthereumChain', [{
      chainId: CHAIN_HEX, chainName: 'Robinhood Chain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: [$('rpc').value.trim()], blockExplorerUrls: ['https://robinhoodchain.blockscout.com'],
    }]);
  }
}

async function waitReceipt(hash) {
  for (;;) {
    await new Promise((res) => setTimeout(res, 2000));
    try {
      const r = await req('eth_getTransactionReceipt', [hash]);
      if (r) return r;
    } catch { /* transient RPC error: keep polling */ }
  }
}

// A sent-but-unconfirmed tx is saved as state.pending before waiting, so a
// closed tab resumes by waiting for that hash instead of sending a duplicate.
async function send(data, to, label) {
  await ensureChain();
  let hash;
  if (state.pending?.label === label) {
    hash = state.pending.hash;
    log(`${label}: resuming wait for earlier tx`, hash);
  } else {
    const tx = { from: account, data };
    if (to) tx.to = to;
    hash = await req('eth_sendTransaction', [tx]);
    state.pending = { label, hash };
    save();
    log(`${label}: sent`, hash);
  }
  const r = await waitReceipt(hash);
  state.pending = null;
  save();
  if (r.status !== '0x1') throw new Error(`${label} reverted (${hash})`);
  const fee = BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice || '0x0');
  state.spentWei = (BigInt(state.spentWei) + fee).toString();
  state.txs.push({ label, hash, gasUsed: parseInt(r.gasUsed, 16), feeWei: fee.toString(), contract: r.contractAddress || null });
  save();
  renderSpent();
  log(`${label}: confirmed, ${parseInt(r.gasUsed, 16).toLocaleString()} gas`);
  return r;
}

// ---- steps ----
async function deployContracts() {
  if (!confirm(`Deploy to Robinhood Chain mainnet from ${account}?\n\nThis spends real ETH and cannot be undone. SeedRegistry's publisher will be this address forever.`)) return;
  const c = state.contracts;
  if (!c.SeedArchive) c.SeedArchive = (await send(`0x${strip(C.SeedArchive.bytecode)}`, null, 'Deploy SeedArchive')).contractAddress;
  save(); render();
  if (!c.ReceiptAnchor) c.ReceiptAnchor = (await send(`0x${strip(C.ReceiptAnchor.bytecode)}`, null, 'Deploy ReceiptAnchor')).contractAddress;
  save(); render();
  if (!c.SeedRegistry) {
    c.SeedRegistry = (await send(registryCreation(C, account), null, 'Deploy SeedRegistry')).contractAddress;
    c.publisher = account;
  }
  save(); render();
}

async function archive() {
  for (const f of release.files) {
    const key = `${release.modelId}:${f.index}`;
    if (state.pieces[key]) continue;
    const r = await send(publishData(C, release.modelId, f.index, f.bytes), state.contracts.SeedArchive, `Publish ${f.label}`);
    state.pieces[key] = r.transactionHash;
    save(); render();
  }
}

async function register() {
  if (account.toLowerCase() !== state.contracts.publisher?.toLowerCase()) {
    throw new Error(`Connected account is not the registry publisher (${state.contracts.publisher}). Switch accounts first.`);
  }
  if (!confirm(`Register Seed ${release.manifest.version} (${release.modelId.slice(0, 16)}…) on mainnet?\n\nThe registry is append-only. This entry can never be edited or removed.`)) return;
  const uri = `seed-archive://${CHAIN_ID}/${state.contracts.SeedArchive}/0x${release.modelId}`;
  // The registry is append-only: a later version names the current latest as
  // its parent, which the manifest records as a model id (null for the first).
  const parent = release.manifest.parent || '0';
  if (parent !== '0' && !/^[0-9a-f]{64}$/.test(parent)) throw new Error(`manifest parent "${parent}" is not a model id`);
  const r = await send(registerData(C, release.modelId, parent, uri), state.contracts.SeedRegistry, 'Register version');
  state.registered = { modelId: release.modelId, version: release.manifest.version, tx: r.transactionHash, uri };
  save(); render();
}

// ---- ui ----
function renderSpent() {
  const wei = BigInt(state.spentWei);
  $('spent').textContent = `Gas spent so far: ${(Number(wei) / 1e18).toFixed(8)} ETH over ${state.txs.length} transactions`;
}
function render() {
  const c = state.contracts;
  $('addresses').replaceChildren(...['SeedArchive', 'ReceiptAnchor', 'SeedRegistry'].flatMap((n) => [
    el('dt', { textContent: n }), el('dd', {}, el('code', { textContent: c[n] || 'not deployed' })),
  ]));
  const deployed = c.SeedArchive && c.ReceiptAnchor && c.SeedRegistry;
  $('deploy').disabled = !account || deployed;
  $('deploy').textContent = deployed ? 'Contracts deployed' : 'Deploy contracts';
  if (release) {
    $('pieces').replaceChildren(...release.files.map((f) => el('span', {
      className: state.pieces[`${release.modelId}:${f.index}`] ? 'ok' : '', title: f.label, textContent: f.short,
    })));
    const done = release.files.every((f) => state.pieces[`${release.modelId}:${f.index}`]);
    $('archive').disabled = !account || !deployed || done;
    $('archive').textContent = done ? 'All pieces published' : 'Publish pieces';
    const reg = state.registered?.modelId === release.modelId;
    $('register').disabled = !account || !done || reg;
    $('register').textContent = reg ? 'Version registered' : 'Register version';
  }
  renderSpent();
}

function guard(fn) {
  return async () => {
    document.querySelectorAll('button').forEach((b) => { b.dataset.was = b.disabled; b.disabled = true; });
    try { await fn(); } catch (e) { log(`Error: ${e.message || e}`); }
    render();
  };
}

$('connect').addEventListener('click', guard(async () => {
  if (!eth()) throw new Error('No browser wallet found. Install MetaMask or Rabby.');
  [account] = await req('eth_requestAccounts');
  await ensureChain();
  $('account').textContent = account;
  $('status').textContent = 'Connected to chain 4663';
  $('status').classList.add('ok');
}));
$('deploy').addEventListener('click', guard(deployContracts));
$('archive').addEventListener('click', guard(archive));
$('register').addEventListener('click', guard(register));
$('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(JSON.stringify(state, null, 2)); $('copy-note').textContent = 'Copied.'; }
  catch { $('copy-note').textContent = 'Copy failed.'; }
});

async function init() {
  $('rpc').value = 'https://rpc.mainnet.chain.robinhood.com';
  C = await (await fetch('/dist/deploy/contracts.json')).json();
  const idx = await (await fetch('/dist/models/index.json')).json();
  const path = idx.models[idx.latest].path;
  const base = `/dist/${path.slice(0, path.lastIndexOf('/') + 1)}`;
  const get = async (p) => new Uint8Array(await (await fetch(base + p)).arrayBuffer());
  const manifestBytes = await get('manifest.json');
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
  const files = [
    { index: MANIFEST_INDEX, label: 'manifest', short: 'M', bytes: manifestBytes },
    { index: TOKENIZER_INDEX, label: 'tokenizer', short: 'T', bytes: await get(manifest.tokenizer.path) },
  ];
  for (let i = 0; i < manifest.weights.chunks.length; i++) {
    files.push({ index: i, label: `weights ${i}`, short: String(i), bytes: await get(manifest.weights.chunks[i].path) });
  }
  release = { manifest, modelId: idx.models[idx.latest].id, files };
  const total = files.reduce((n, f) => n + f.bytes.length, 0);
  $('model-info').textContent = `Seed ${manifest.version} · model id ${release.modelId.slice(0, 16)}… · ${files.length} pieces, ${(total / 1024).toFixed(0)} KB`;
  render();
}
init().catch((e) => log(`Init failed: ${e.message}`));
