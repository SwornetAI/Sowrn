import { encodeReceipt, decodeReceipt } from '../engine/receipts.js';
import { shapePrompt } from '../engine/prompt.js';
import { collect, analyze, DEFAULTS } from './scanner.js';
import { anchoredAt, anchorCalldata, rpcClient } from '../engine/chain.js';
import { toHex } from '../engine/hex.js';
import { $, el, short, store } from './util.js';

// Grok is told the session only while a holder day pass is valid, for the
// holder allowance; otherwise Grok requests carry nothing that links them.
function holderHeader() {
  try {
    const until = JSON.parse(localStorage.getItem('seed.holder.passUntil'));
    const s = localStorage.getItem('seed.grow.session');
    return until > Date.now() && /^[0-9a-f]{32}$/.test(s || '') ? { 'x-seed-session': s } : {};
  } catch { return {}; }
}

// ---- routing ----
const VIEWS = ['home', 'ask', 'verify', 'grow', 'arena', 'holders', 'agents', 'docs', 'scan', 'model', 'why', 'changelog'];
// Surface views are for using Swornet; soil views are for growing it.
const SOIL = new Set(['grow', 'arena', 'holders']);
let shown = null;
function route() {
  let name = location.hash.slice(1) || 'home';
  if (name.startsWith('r=')) {
    $('receipt-in').value = location.href;
    name = 'verify';
    if (ready) runVerify();
  }
  if (!VIEWS.includes(name)) name = 'home';
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== name;
  document.body.dataset.view = name;
  document.body.dataset.layer = name === 'home' ? 'home' : SOIL.has(name) ? 'soil' : 'surface';
  document.querySelectorAll('.app-nav a, .menu-sheet a[href^="#"]:not([data-scroll])').forEach((a) => {
    if (a.getAttribute('href') === `#${name}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  if (shown !== null && shown !== name) scrollTo({ top: 0, behavior: 'instant' });
  shown = name;
  dispatchEvent(new CustomEvent('seed:view', { detail: { name } }));
  if (name === 'ask' || name === 'verify') document.querySelector(`#view-${name} textarea`)?.focus({ preventScroll: true });
}
addEventListener('hashchange', route);

// Model events for the landing page. The latest of each is also kept on
// window.seedState, so a script that loads later can catch up.
window.seedState = {};
const SAMPLE_BYTES = 256 * 1024;
function emit(type, detail) {
  window.seedState[type] = detail;
  dispatchEvent(new CustomEvent(`seed:${type}`, { detail }));
}

// ---- model worker ----
function concatBytes(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const worker = new Worker('/web/worker.js', { type: 'module' });
let ready = false;
let manifest = null;
let modelId = null;
let verified = 0; // display blocks checked
let piecesDone = 0; // weight pieces checked
let lastReceipt = null;
let lastOutput = '';
let grokOn = false;
let promptShown = ''; // what the model was given (a question is wrapped)
let promptTyped = ''; // what the person typed

// The page shows the weights as 16 blocks. v0.1 is exactly 16 pieces of
// 64 KB; a bigger release has more pieces, so each block then stands for a
// run of consecutive pieces, and it lights up once every piece in it matched.
const BLOCKS = 16;
let group = [];

worker.onmessage = ({ data: m }) => {
  if (m.type === 'progress') {
    const mb = (n) => (n / 1048576).toFixed(1);
    $('status').textContent = m.totalBytes > 2 * 1048576
      ? `Downloading and checking Swornet: ${mb(m.bytes)} of ${mb(m.totalBytes)} MB`
      : `Verifying ${m.done}/${m.total} pieces`;
    piecesDone = m.done;
    const per = Math.ceil(m.total / BLOCKS);
    const blocks = Math.ceil(m.total / per);
    group.push(m.piece);
    if (m.done % per !== 0 && m.done !== m.total) return;
    // Pictures need only a sample of each block; keeping whole blocks would
    // hold a second copy of the weights on this thread.
    const whole = group.length === 1 ? group[0] : concatBytes(group);
    const piece = whole.length > SAMPLE_BYTES ? whole.slice(0, SAMPLE_BYTES) : whole;
    group = [];
    verified = Math.ceil(m.done / per);
    (window.seedState.pieces ||= [])[verified - 1] = piece;
    emit('progress', { done: verified, total: blocks, source, piece, pieces: [(verified - 1) * per + 1, m.done] });
  } else if (m.type === 'ready') {
    ready = true;
    manifest = m.manifest;
    modelId = m.modelId;
    registry = m.registry;
    $('status').textContent = `Swornet ${manifest.version} · verified${source === 'chain' ? ' from chain' : notOnChain ? ' from this server (not on chain yet)' : bootError ? ' from this server (chain unreachable)' : ''}`;
    $('status').classList.add('ok');
    // Larger releases answer at more length; start from the release's own setting.
    if (manifest.sampling?.maxTokens) $('maxTokens').value = String(Math.min(Number($('maxTokens').max), manifest.sampling.maxTokens));
    $('ask-btn').disabled = false;
    $('verify-btn').disabled = false;
    renderModel();
    emit('ready', { manifest, modelId, source, chain });
    if (location.hash.startsWith('#r=')) runVerify();
  } else if (m.type === 'token') {
    showOutput(m.text);
    emit('token', { text: m.text, prompt: promptShown });
  } else if (m.type === 'done') {
    busy = false;
    $('ask-btn').disabled = false;
    $('stop-btn').hidden = true;
    showOutput(m.output);
    emit('done', { output: m.output, prompt: promptShown, receipt: m.receipt || null, commitment: m.commitment || null });
    $('speed').textContent = m.tokens ? `${m.tokens} tokens · ${(m.tokens / (m.ms / 1000)).toFixed(0)}/s` : '';
    if (m.receipt) {
      lastReceipt = m.receipt;
      lastOutput = m.output;
      $('grok').hidden = !grokOn;
      $('grok-text').textContent = '';
      $('grok-btn').disabled = false;
      $('anchor-note').textContent = '';
      $('anchor-btn').hidden = !chain;
      $('anchor-btn').disabled = false;
      showReceipt(m.receipt, m.commitment);
      const hist = store.get('seed.receipts', []);
      hist.unshift({ receipt: m.receipt, commitment: m.commitment });
      store.set('seed.receipts', hist.slice(0, 50));
      renderHistory();
    }
  } else if (m.type === 'replayed') {
    verifyPending = false;
    showVerify(m.result);
  } else if (m.type === 'error' && !ready && source === 'chain') {
    // Chain unreachable or a piece missing: fall back to this server, say so.
    bootError = m.message;
    $('status').textContent = 'Chain unreachable, loading from this server…';
    emit('fallback', { message: m.message });
    loadFromServer().catch(() => { $('status').textContent = `Error: ${m.message}`; });
  } else if (m.type === 'error') {
    busy = false;
    if (verifyPending) { verifyPending = false; $('verify-out').replaceChildren(el('p', { className: 'verdict bad', textContent: `Replay failed: ${m.message}` })); }
    $('status').textContent = `Error: ${m.message}`;
    $('ask-btn').disabled = !ready;
    $('stop-btn').hidden = true;
  }
};

// Source preference: 'chain' (default when a deployment exists) or 'server'.
let chain = null;
let source = 'server';
let registry = null;
let bootError = null;
let bitcoin = null;

// Every release this server holds: { latest, models: { version: { id, path } } }.
let modelIndex = null;
// True when the newest release is not on chain yet, so it loads from here.
let notOnChain = false;

async function loadFromServer() {
  const idx = modelIndex || (modelIndex = await (await fetch('/dist/models/index.json')).json());
  source = 'server';
  worker.postMessage({ type: 'load', source, root: '/dist/', manifest: idx.models[idx.latest].path });
}

// Where to load the release a receipt was made with, when it is not the loaded one.
function releaseFor(id) {
  const hit = Object.values(modelIndex?.models || {}).find((m) => m.id === id);
  return hit ? { root: '/dist/', manifest: hit.path } : null;
}

async function boot() {
  try {
    chain = await fetch('/dist/chain.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
    bitcoin = await fetch('/dist/bitcoin.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
    modelIndex = await fetch('/dist/models/index.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const newest = modelIndex?.models?.[modelIndex.latest];
    notOnChain = Boolean(chain && newest && !chain.models?.[newest.id]);
    const want = store.get('seed.source', 'chain');
    if (chain && want === 'chain' && !notOnChain) {
      source = 'chain';
      $('status').textContent = `Reading Swornet from ${chain.name}…`;
      worker.postMessage({ type: 'load', source, chain });
    } else {
      await loadFromServer();
    }
  } catch {
    $('status').textContent = 'No model found. Run npm run pack.';
  }
}

// ---- grok (optional, off-device, unverified) ----
fetch('/api/health').then((r) => r.json()).then((h) => { grokOn = Boolean(h.grok); }).catch(() => {});

$('grok-btn').addEventListener('click', async () => {
  $('grok-btn').disabled = true;
  $('grok-text').textContent = 'Asking Grok…';
  try {
    const r = await fetch('/api/grok', { method: 'POST', headers: { 'content-type': 'application/json', ...holderHeader() }, body: JSON.stringify({ prompt: promptTyped, seedAnswer: lastOutput }) });
    const j = await r.json();
    $('grok-text').textContent = r.ok ? j.text : j.error;
  } catch {
    $('grok-text').textContent = 'Could not reach this server.';
  }
  $('grok-btn').disabled = false;
});

// ---- anchor a receipt commitment (optional, from the user's own wallet) ----
const CHAIN_HEX = (id) => `0x${id.toString(16)}`;
$('anchor-btn').addEventListener('click', async () => {
  const commitment = $('r-commit').textContent;
  const note = $('anchor-note');
  if (!chain || !/^[0-9a-f]{64}$/.test(commitment)) return;
  if (!window.ethereum) { note.textContent = 'Anchoring needs a browser wallet such as MetaMask or Rabby.'; return; }
  const ok = confirm(`Anchor this commitment on ${chain.name}?\n\nOnly the hash is published, never the prompt or answer. Your wallet pays a tiny fee, and anyone will be able to see that this wallet anchored this commitment.`);
  if (!ok) return;
  $('anchor-btn').disabled = true;
  try {
    const eth = window.ethereum;
    const [from] = await eth.request({ method: 'eth_requestAccounts' });
    if (parseInt(await eth.request({ method: 'eth_chainId' }), 16) !== chain.chainId) {
      try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_HEX(chain.chainId) }] }); }
      catch (e) {
        if (e.code !== 4902) throw e;
        await eth.request({ method: 'wallet_addEthereumChain', params: [{ chainId: CHAIN_HEX(chain.chainId), chainName: chain.name, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: [chain.rpc], blockExplorerUrls: [chain.explorer] }] });
      }
    }
    // Never send on another chain: some wallets add a network without switching to it.
    if (parseInt(await eth.request({ method: 'eth_chainId' }), 16) !== chain.chainId) throw new Error(`your wallet is not on ${chain.name}; switch to it and try again`);
    const hash = await eth.request({ method: 'eth_sendTransaction', params: [{ from, to: chain.contracts.ReceiptAnchor, data: anchorCalldata(commitment), chainId: CHAIN_HEX(chain.chainId) }] });
    note.textContent = 'Sent. Waiting for the block…';
    const call = rpcClient(chain.rpc);
    let r = null;
    for (let i = 0; !r && i < 90; i++) { await new Promise((res) => setTimeout(res, 2000)); r = await call('eth_getTransactionReceipt', [hash]).catch(() => null); }
    note.replaceChildren(r?.status === '0x1' ? 'Anchored. ' : 'Not confirmed yet. ', el('a', { href: `${chain.explorer}/tx/${hash}`, target: '_blank', rel: 'noopener noreferrer', textContent: 'View the transaction' }));
  } catch (e) {
    note.textContent = e.code === 4001 ? 'Cancelled in the wallet.' : `Could not anchor: ${e.message}`;
    $('anchor-btn').disabled = false;
  }
});

async function showAnchor(commitment) {
  if (!chain || !/^[0-9a-f]{64}$/.test(commitment || '')) return;
  const dd = el('dd', { className: 'muted', textContent: 'Checking…' });
  $('verify-out').querySelector('dl')?.append(el('dt', { textContent: 'Anchored' }), dd);
  try {
    const t = await anchoredAt({ rpc: chain.rpc, anchor: chain.contracts.ReceiptAnchor, commitment });
    dd.className = t ? 'ok-text' : 'muted';
    dd.textContent = t ? `On ${chain.name} since ${new Date(t * 1000).toLocaleString()}` : 'Not anchored on chain';
  } catch { dd.textContent = 'Could not read the chain'; }
}

function switchSource(to) {
  store.set('seed.source', to);
  location.reload();
}

// ---- ask ----
function settings() {
  const n = (id) => Number($(id).value);
  return { temperature: n('temperature'), topP: n('topP'), repPenalty: n('repPenalty'), maxTokens: n('maxTokens'), seed: n('seed') >>> 0 };
}

function showOutput(text) {
  const out = $('output');
  out.replaceChildren(el('span', { className: 'prompt', textContent: promptShown }), document.createTextNode(text));
}

// One answer at a time: other boxes on the page submit this same form.
let busy = false;
$('ask-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!ready || busy) return;
  busy = true;
  promptTyped = $('prompt').value;
  const shaped = shapePrompt(promptTyped, manifest);
  promptShown = shaped.prompt;
  $('receipt').hidden = true;
  $('ask-btn').disabled = true;
  $('stop-btn').hidden = false;
  $('speed').textContent = '';
  showOutput('');
  worker.postMessage({ type: 'generate', prompt: promptShown, settings: { ...settings(), ...(shaped.stop ? { stop: shaped.stop } : {}) } });
});
$('stop-btn').addEventListener('click', () => worker.postMessage({ type: 'stop' }));

function shareLink(r) {
  return `${location.origin}${location.pathname}#r=${encodeReceipt(r)}`;
}
function showReceipt(r, c) {
  $('receipt').hidden = false;
  $('r-commit').textContent = c;
  $('r-model').textContent = r.model;
  $('copy-note').textContent = '';
}
async function copy(text, note) {
  try { await navigator.clipboard.writeText(text); $('copy-note').textContent = note; }
  catch { $('copy-note').textContent = 'Copy failed. Select and copy by hand.'; }
}
$('copy-link').addEventListener('click', () => lastReceipt && copy(shareLink(lastReceipt), 'Replay link copied. It contains your prompt.'));
$('copy-commit').addEventListener('click', () => copy($('r-commit').textContent, 'Commitment copied. It reveals nothing on its own.'));
$('save-receipt').addEventListener('click', () => {
  if (!lastReceipt) return;
  const a = el('a', { href: URL.createObjectURL(new Blob([JSON.stringify(lastReceipt, null, 2)], { type: 'application/json' })), download: `seed-receipt-${$('r-commit').textContent.slice(0, 12)}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

function renderHistory() {
  const hist = store.get('seed.receipts', []);
  const list = $('history');
  list.replaceChildren();
  if (!hist.length) { list.append(el('li', { className: 'muted', textContent: 'No receipts yet.' })); return; }
  for (const h of hist) {
    const when = new Date(h.receipt.at * 1000).toLocaleString();
    const btn = el('button', { type: 'button', className: 'ghost', textContent: 'Open in Verify' });
    btn.addEventListener('click', () => { $('receipt-in').value = JSON.stringify(h.receipt); location.hash = 'verify'; });
    list.append(el('li', {},
      el('span', { textContent: h.receipt.prompt.slice(0, 120) || '(empty prompt)' }),
      el('span', { className: 'muted small', textContent: `${when} · ${short(h.commitment)}` }),
      btn));
  }
}
$('clear-history').addEventListener('click', () => { store.set('seed.receipts', []); renderHistory(); });

// ---- verify ----
let verifyPending = false;
function parseReceipt(text) {
  const t = text.trim();
  const i = t.indexOf('#r=');
  const r = t.startsWith('{') ? JSON.parse(t) : decodeReceipt(i >= 0 ? t.slice(i + 3) : t);
  if (!r || typeof r !== 'object' || typeof r.model !== 'string' || typeof r.prompt !== 'string'
    || typeof r.output !== 'string' || !r.settings || typeof r.settings !== 'object') throw new Error('not a receipt');
  return r;
}
function runVerify() {
  const out = $('verify-out');
  out.hidden = false;
  let r;
  try { r = parseReceipt($('receipt-in').value); }
  catch { out.replaceChildren(el('p', { className: 'verdict bad', textContent: 'That is not a receipt.' })); return; }
  out.replaceChildren(el('p', { className: 'muted', textContent: busy ? 'Replaying after the current answer…' : 'Replaying…' }));
  verifyPending = true;
  worker.postMessage({ type: 'replay', receipt: r, other: releaseFor(r.model) });
  out.dataset.claimed = r.output;
}
$('verify-form').addEventListener('submit', (e) => { e.preventDefault(); if (ready) runVerify(); });

function showVerify(res) {
  const out = $('verify-out');
  const ok = res.matches;
  const why = !res.sameModel
    ? 'This receipt was made with a model this page does not hold, so it cannot be replayed here.'
    : ok ? `Same model (Swornet ${res.version}), same prompt, same seed and settings: the replay produced the exact same words.`
      : 'The replay produced different words. The claimed answer did not come from this model with these settings.';
  out.replaceChildren(
    el('p', { className: `verdict ${ok ? 'ok' : 'bad'}`, textContent: ok ? 'Match' : 'No match' }),
    el('p', { textContent: why }),
    el('dl', {}, el('dt', { textContent: 'Commitment' }), el('dd', {}, el('code', { textContent: res.commitment }))),
    el('div', { className: 'compare' },
      el('div', {}, el('strong', { textContent: 'Claimed\n' }), out.dataset.claimed || ''),
      el('div', {}, el('strong', { textContent: 'Replayed\n' }), res.output)),
  );
  showAnchor(res.commitment);
}

// ---- privacy scan ----
$('scan-rpc').value = store.get('seed.rpc', DEFAULTS.rpc);
$('scan-explorer').value = store.get('seed.explorer', DEFAULTS.explorer);
$('scan-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const rpc = $('scan-rpc').value.trim();
  const explorer = $('scan-explorer').value.trim();
  store.set('seed.rpc', rpc);
  store.set('seed.explorer', explorer);
  $('scan-status').textContent = 'Scanning…';
  try {
    const data = await collect($('scan-addr').value.trim(), { rpc, explorer });
    renderScan(analyze(data), data);
    $('scan-status').textContent = '';
  } catch (err) {
    $('scan-status').textContent = err.message;
  }
});
function renderScan(res, data) {
  const out = $('scan-out');
  out.hidden = false;
  const bar = el('span');
  bar.style.width = `${res.score}%`;
  const meter = el('div', { className: 'meter' }, bar);
  const kids = [
    el('div', { className: 'score' }, el('b', { textContent: String(res.score) }), el('span', { textContent: `${res.grade} · out of 100` })),
    meter,
  ];
  if (res.partial) kids.push(el('p', { className: 'muted small', textContent: `Partial scan: ${data.errors.join(' · ')}` }));
  if (!res.findings.length) kids.push(el('p', { textContent: 'Nothing obvious leaks from what we could read.' }));
  for (const f of res.findings) {
    kids.push(el('div', { className: 'finding' },
      el('h3', {}, f.title, el('span', { textContent: `−${f.penalty}` })),
      el('p', { textContent: f.detail }),
      el('p', { className: 'muted small', textContent: `Fix: ${f.fix}` })));
  }
  out.replaceChildren(...kids);
}

// ---- model ----
function renderModel() {
  const m = manifest;
  const out = $('model-out');
  const facts = el('div', { className: 'facts' },
    ...[[m.parameters >= 1e7 ? `${(m.parameters / 1e6).toFixed(1)}M` : m.parameters.toLocaleString(), 'parameters'],
      [m.weights.bytes >= 1e7 ? `${(m.weights.bytes / 1e6).toFixed(0)} MB` : `${(m.weights.bytes / 1024).toFixed(0)} KB`, `${m.weights.chunks.length.toLocaleString()} verified pieces`],
      [(m.training.steps ?? 0).toLocaleString(), 'training steps'],
      [m.training.valLoss?.toFixed(3) ?? '–', 'validation loss (nats)']]
      .map(([b, s]) => el('div', {}, el('b', { textContent: b }), el('span', { textContent: s }))));
  // Large releases have well over a thousand pieces: draw them as small unnumbered cells.
  const dense = m.weights.chunks.length > 200;
  const chunks = el('div', { className: dense ? 'chunks dense' : 'chunks', ariaLabel: 'Weight pieces' },
    ...m.weights.chunks.map((c, i) => el('span', { className: i < piecesDone ? 'ok' : '', title: `${i}: ${c.sha256}`, textContent: dense ? '' : String(i) })));
  const c = m.config;
  out.replaceChildren(
    facts, chunks,
    el('dl', {},
      el('dt', { textContent: 'Model id' }), el('dd', {}, el('code', { textContent: modelId })),
      el('dt', { textContent: 'Weights' }), el('dd', {}, el('code', { textContent: m.weights.sha256 })),
      el('dt', { textContent: 'Architecture' }), el('dd', { textContent: `${c.layers} layers, width ${c.dim}, ${c.heads} heads, context ${c.ctx}, vocabulary ${c.vocab}` }),
      el('dt', { textContent: 'Training data' }), el('dd', { textContent: m.training.licence || (m.training.sources || []).map((x) => x.licence).filter(Boolean).join('; ') || '–' })),
    chainSection(),
    el('h2', { textContent: 'Trained on' }),
    el('ul', { className: 'sources' }, ...m.training.sources.map((s) => el('li', { textContent: s.title }))),
  );
}

function chainSection() {
  const box = el('div', { className: 'onchain' }, el('h2', { textContent: 'On chain' }));
  if (!chain) {
    box.append(el('p', { className: 'muted small', textContent: 'This build has no on-chain deployment.' }));
    return box;
  }
  const link = (addr, kind = 'address') => el('a', { href: `${chain.explorer}/${kind}/${addr}`, target: '_blank', rel: 'noopener noreferrer' }, el('code', { textContent: addr }));
  const here = chain.models[modelId];
  const status = source === 'chain'
    ? `Loaded from ${chain.name}. Every piece was read from transaction calldata and matched its on-chain hash.`
    : `Loaded from this server${bootError ? ` because the chain read failed (${bootError})` : ''}. The hashes are the same as the on-chain release.`;
  box.append(
    el('p', { className: 'small', textContent: status }),
    el('dl', {},
      el('dt', { textContent: 'Registry' }), el('dd', {}, registry
        ? el('span', { className: registry.registered ? 'ok-text' : 'bad-text', textContent: registry.registered ? `Registered · ${registry.versions} version${registry.versions === 1 ? "" : "s"} in the registry` : 'Not registered' })
        : el('span', { className: 'muted', textContent: source === 'chain' ? 'Could not read the registry' : 'Not checked (loaded from server)' })),
      el('dt', { textContent: 'SeedRegistry' }), el('dd', {}, link(chain.contracts.SeedRegistry)),
      el('dt', { textContent: 'SeedArchive' }), el('dd', {}, link(chain.contracts.SeedArchive)),
      el('dt', { textContent: 'ReceiptAnchor' }), el('dd', {}, link(chain.contracts.ReceiptAnchor)),
      el('dt', { textContent: 'Publisher' }), el('dd', {}, link(chain.publisher)),
      ...(here ? [el('dt', { textContent: 'Register tx' }), el('dd', {}, link(here.registerTx, 'tx'))] : [])),
    bitcoinSection(),
    el('div', { className: 'row wrap' },
      el('button', { type: 'button', className: 'ghost', textContent: source === 'chain' ? 'Load from this server instead' : `Load from ${chain.name}`,
        onclick: () => switchSource(source === 'chain' ? 'server' : 'chain') })),
  );
  return box;
}

// The manifest inscribed on Bitcoin. Checked only when asked: it contacts
// the inscription content host and mempool.space.
// Rebuild the weights from their inscriptions and hash them against the
// manifest, block by block, then the tokenizer.
async function wholeModelOnBitcoin(ins) {
  const get = (id) => fetch(bitcoin.contentApi + id).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); });
  const sha = async (b) => toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', b)));
  const parts = await Promise.all(ins.weights.map(async (id) => JSON.parse(new TextDecoder().decode(await get(id)))));
  const bytes = new Uint8Array(manifest.weights.bytes);
  for (const p of parts) {
    const data = Uint8Array.from(atob(p.data), (c) => c.charCodeAt(0));
    if (!Number.isInteger(p.offset) || p.offset < 0 || p.offset + data.length > bytes.length) return false;
    bytes.set(data, p.offset);
  }
  let at = 0;
  for (const c of manifest.weights.chunks) {
    if (await sha(bytes.subarray(at, at + c.bytes)) !== c.sha256) return false;
    at += c.bytes;
  }
  if (at !== bytes.length) return false;
  return (await sha(await get(ins.tokenizer))) === manifest.tokenizer.sha256;
}

function bitcoinSection() {
  const ins = bitcoin?.inscriptions?.[modelId];
  if (!ins) return el('span');
  const result = el('span', { className: 'muted small', role: 'status' });
  const check = el('button', { type: 'button', className: 'ghost', textContent: 'Check on Bitcoin' });
  check.onclick = async () => {
    check.disabled = true;
    result.className = 'muted small';
    result.textContent = 'Fetching the inscription…';
    try {
      const [body, status] = await Promise.all([
        fetch(bitcoin.contentApi + ins.inscription).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); }),
        fetch(`${bitcoin.statusApi}${ins.txid}/status`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      const digest = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
      const same = digest === modelId;
      const when = status?.confirmed ? `confirmed in block ${status.block_height.toLocaleString()}` : 'still waiting for its first block';
      let whole = null;
      if (same && ins.weights) {
        result.textContent = 'Manifest matches. Fetching the weights and tokenizer from Bitcoin…';
        whole = await wholeModelOnBitcoin(ins).catch(() => null);
      }
      result.className = same && whole !== false ? 'ok-text small' : 'bad-text small';
      result.textContent = !same ? 'Mismatch: the inscription does not hash to this model id.'
        : whole === false ? 'Mismatch: the inscribed weights or tokenizer do not match this manifest.'
          : whole ? `Match: the manifest, all ${ins.weights.length} weight parts and the tokenizer on Bitcoin are this model (manifest ${when}).`
            : `Match: the inscribed manifest hashes to this model id (${when}).${ins.weights ? ' The weights are still waiting for their blocks.' : ''}`;
    } catch (e) {
      result.textContent = `Could not check: ${e.message}`;
    }
    check.disabled = false;
  };
  return el('div', {},
    el('dl', {},
      el('dt', { textContent: 'Bitcoin' }),
      el('dd', {}, el('a', { href: bitcoin.explorer + ins.inscription, target: '_blank', rel: 'noopener noreferrer' }, el('code', { textContent: ins.inscription })))),
    ...(ins.weights ? [el('dl', {},
      el('dt', { textContent: 'Weights' }),
      el('dd', {}, ...ins.weights.flatMap((id, i) => [i ? ' ' : '', el('a', { href: bitcoin.explorer + id, target: '_blank', rel: 'noopener noreferrer', textContent: `part ${i + 1}` })]),
        ' ', el('a', { href: bitcoin.explorer + ins.tokenizer, target: '_blank', rel: 'noopener noreferrer', textContent: 'tokenizer' })))] : []),
    el('p', { className: 'small', textContent: ins.weights
      ? 'The manifest, whose sha256 is the model id, is inscribed on Bitcoin, and so are the weights in parts and the tokenizer as their blocks confirm.'
      : 'The manifest, which holds the hash of every weight piece and the tokenizer, is inscribed on Bitcoin. Its sha256 is the model id.' }),
    el('div', { className: 'row wrap' }, check, result));
}

route();
renderHistory();
boot();
