// Landing page: the SWORN-01 handheld and ticker up top, then a live demo that
// counts what leaves the tab, a feed, a receipt that checks itself, the step
// chain, token, menu and in-page navigation.
//
// Privacy: every request here is a plain GET (or an RPC read) with no session
// id, no cookie and nothing the visitor typed.

import { sha256 } from '../engine/sha256.js';
import { canonical } from '../engine/format.js';
import { encodeReceipt } from '../engine/receipts.js';
import { PAL, SPRITE, FACE, drawSprite } from './pixel.js';
import { query as $, queryAll as $$, short, rgba, reduce, fmt, clamp01, easeOut } from './util.js';

const onHome = () => document.body.dataset.view === 'home';
const live = () => onHome() && document.visibilityState === 'visible';
const C = { bone: [241, 236, 226], ash: [154, 145, 131], amber: [255, 173, 51] };

async function getJSON(url) {
  try {
    const r = await fetch(url, { cache: 'no-store', credentials: 'omit' });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

// ---------- toast and copy ----------
const toastEl = $('.toast');
let toastTimer = 0;
function toast(text) {
  toastEl.textContent = text;
  toastEl.hidden = false;
  toastEl.removeAttribute('data-out');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.setAttribute('data-out', '');
    setTimeout(() => { toastEl.hidden = true; }, 220);
  }, 1600);
}
async function copy(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { toast('Copy failed. Select it by hand.'); }
}

// ================= SWORN-01: the handheld =================
// A 160x120 LCD drawn at its real resolution and scaled up with hard pixels.
// It checks the 16 weight blocks, hatches when all of them match, and then
// answers whatever you type, using the same model and receipt as the Ask view.
const LCD_W = 160, LCD_H = 120;
const lcd = {
  canvas: $('#lcd'), sr: $('[data-lcd-sr]'), led: $('[data-led]'),
  total: 16, done: 0, doneAt: [], ok: false, okAt: 0,
  mode: 'boot', // boot | hatch | idle | wait | think | talk | said
  prompt: '', text: '', queued: null, stats: { step: '…', loss: '…' },
  raf: 0, lastDraw: 0, visible: true, fontOk: false,
};
lcd.ctx = lcd.canvas.getContext('2d');

function sprite(rows, x0, y0, px, patch) { drawSprite(lcd.ctx, rows, x0, y0, px, patch); }
function creature(x, y, px, now, face) {
  const bob = reduce.matches ? 0 : Math.floor(now / 420) % 2;
  const blink = !reduce.matches && now % 3600 < 140;
  const patch = face ? { ...FACE[face] } : blink ? { ...FACE.blink } : {};
  sprite(SPRITE.body, x, y + bob * px, px, patch);
  // antenna on the top corner, with a blinking tip
  const c = lcd.ctx, ax = x + 7 * px, ay = y + bob * px;
  c.fillStyle = PAL.on;
  c.fillRect(ax + px / 2, ay - px * 2, px, px * 2);
  c.fillStyle = Math.floor(now / 500) % 2 ? PAL.hot : PAL.dim;
  c.fillRect(ax, ay - px * 3, px * 2, px);
}

function txt(s, x, y, color = PAL.on, align = 'left') {
  const c = lcd.ctx;
  c.fillStyle = color; c.textAlign = align; c.textBaseline = 'top';
  c.fillText(s, x, y);
}
function wrap(s, cols) {
  const out = [];
  for (const para of s.split('\n')) {
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      if ((line + word).length > cols) {
        if (line.trim()) out.push(line.trimEnd());
        line = word.trimStart();
        while (line.length > cols) { out.push(line.slice(0, cols)); line = line.slice(cols); }
      } else line += word;
    }
    out.push(line.trimEnd());
  }
  return out;
}

function frame(now) {
  const c = lcd.ctx;
  c.fillStyle = PAL.bg; c.fillRect(0, 0, LCD_W, LCD_H);
  // the LCD's unlit pixel grid
  c.fillStyle = PAL.ghost;
  for (let y = 0; y < LCD_H; y += 2) c.fillRect(0, y, LCD_W, 1);
  c.font = '10px Departure, monospace';

  // status bar
  txt('SWORN-01', 4, 3, PAL.dim);
  txt(lcd.ok ? `V${String(window.seedState?.ready?.manifest?.version ?? '0.2.0').replace(/\.0$/, '')}` : `${lcd.done}/${lcd.total}`, LCD_W - 4, 3, PAL.dim, 'right');
  c.fillStyle = PAL.dim; c.fillRect(4, 14, LCD_W - 8, 1);

  const blinkOn = reduce.matches || Math.floor(now / 520) % 2 === 0;
  if (lcd.mode === 'boot') {
    txt('READING CHAIN 4663', LCD_W / 2, 22, PAL.on, 'center');
    const s = 14, gx = (LCD_W - 8 * s) / 2 + 1;
    for (let i = 0; i < lcd.total; i++) {
      const x = gx + (i % 8) * s, y = 40 + Math.floor(i / 8) * s;
      const lit = i < lcd.done;
      const fresh = lit && !reduce.matches && now - (lcd.doneAt[i] || 0) < 260;
      c.fillStyle = lit ? (fresh ? PAL.hot : PAL.on) : PAL.dim;
      if (lit) c.fillRect(x, y, s - 3, s - 3);
      else if (i === lcd.done && blinkOn) { c.fillRect(x, y, s - 3, 1); c.fillRect(x, y + s - 4, s - 3, 1); c.fillRect(x, y, 1, s - 3); c.fillRect(x + s - 4, y, 1, s - 3); }
      else c.fillRect(x + 4, y + 4, s - 11, s - 11);
    }
    txt(lcd.done ? `BLOCK ${String(lcd.done).padStart(2, '0')} SHA-256 OK` : 'WAITING FOR BLOCK 01', LCD_W / 2, 76, PAL.on, 'center');
    const w = Math.round(((LCD_W - 24) * lcd.done) / lcd.total);
    c.fillStyle = PAL.dim; c.fillRect(12, 94, LCD_W - 24, 6);
    c.fillStyle = PAL.on; c.fillRect(12, 94, w, 6);
    if (blinkOn) txt('DO NOT TRUST. VERIFY.', LCD_W / 2, 106, PAL.dim, 'center');
    return;
  }

  if (lcd.mode === 'hatch') {
    const t = reduce.matches ? 9 : (now - lcd.okAt) / 1000;
    if (t < 1.6) {
      const wob = reduce.matches ? 0 : Math.round(Math.sin(t * 22) * (t > 0.6 ? 2 : 1));
      sprite(SPRITE.egg, 56 + wob, 28, 3);
      txt('ALL 16 BLOCKS MATCH', LCD_W / 2, 84, PAL.on, 'center');
      if (t > 1) { c.fillStyle = PAL.bg; for (let k = 0; k < 6; k++) c.fillRect(59 + wob + k * 7, 52 + (k % 2) * 3, 3, 3); }
    } else if (t < 1.85) {
      c.fillStyle = PAL.hot; c.fillRect(0, 16, LCD_W, LCD_H - 16);
    } else {
      creature(56, 30, 3, now, 'smile');
      txt('HELLO. I AM SWORNET.', LCD_W / 2, 86, PAL.on, 'center');
      txt(`${fmt(window.seedState?.ready?.manifest?.parameters ?? 97536768)} PARAMS`, LCD_W / 2, 100, PAL.dim, 'center');
      if (t > 4.2) setMode('idle');
    }
    return;
  }

  if (lcd.mode === 'idle' || lcd.mode === 'wait') {
    creature(10, 32, 3, now);
    txt('STEP', 70, 28, PAL.dim); txt(String(lcd.stats.step), 156, 28, PAL.on, 'right');
    txt('LOSS', 70, 42, PAL.dim); txt(String(lcd.stats.loss), 156, 42, PAL.on, 'right');
    txt('BOOKS', 70, 56, PAL.dim); txt('15', 156, 56, PAL.on, 'right');
    txt('MOOD', 70, 70, PAL.dim); txt(lcd.mode === 'wait' ? 'BUSY' : 'CURIOUS', 156, 70, PAL.on, 'right');
    c.fillStyle = PAL.dim; c.fillRect(4, 92, LCD_W - 8, 1);
    if (blinkOn) txt(lcd.mode === 'wait' ? 'STILL HATCHING...' : 'TYPE BELOW, PRESS A', LCD_W / 2, 100, PAL.on, 'center');
    return;
  }

  // think, talk, said: the text fills the screen, the cube sits in a corner
  const cols = Math.floor((LCD_W - 10) / Math.max(1, c.measureText('M').width));
  const lines = wrap(lcd.prompt, cols).map((l) => [l, PAL.dim]).concat(
    wrap(lcd.text.replace(/^\s+/, ''), cols).map((l) => [l, PAL.on]));
  const maxLines = 6;
  lines.slice(-maxLines).forEach(([l, col], i) => txt(l, 5, 20 + i * 11, col));
  if (lcd.mode === 'think') {
    const dots = reduce.matches ? 3 : 1 + (Math.floor(now / 300) % 3);
    txt('.'.repeat(dots), 5, 20 + Math.min(lines.length, maxLines) * 11, PAL.on);
  }
  creature(LCD_W - 40, 84, 2, now, lcd.mode === 'talk' && Math.floor(now / 140) % 2 ? 'talk' : lcd.mode === 'think' ? 'up' : null);
  c.fillStyle = PAL.dim; c.fillRect(4, 88, LCD_W - 52, 1);
  if (lcd.mode === 'said') { txt('A: AGAIN', 5, 94, PAL.on); txt('B: RECEIPT', 5, 106, PAL.on); }
  else txt(lcd.mode === 'think' ? 'THINKING' : 'WRITING', 5, 100, PAL.dim);
}

function setMode(mode) {
  lcd.mode = mode;
  const say = {
    hatch: 'All 16 blocks match. Swornet is ready.',
    idle: 'Swornet is ready. Type the start of a sentence and press A.',
    wait: 'Swornet is still checking its weights. Your sentence will run when it is ready.',
    think: 'Swornet is thinking.',
  }[mode];
  if (say) lcd.sr.textContent = say;
  kickLcd();
}

function lcdLoop(now) {
  lcd.raf = 0;
  // An LCD refreshes slowly: 15 frames a second is plenty and saves battery.
  if (now - lcd.lastDraw >= 66) { frame(now); lcd.lastDraw = now; }
  const still = reduce.matches && !['hatch', 'think', 'talk'].includes(lcd.mode);
  if (lcd.visible && document.visibilityState === 'visible' && onHome() && !still) lcd.raf = requestAnimationFrame(lcdLoop);
}
function kickLcd() {
  if (reduce.matches) frame(performance.now());
  if (!lcd.raf) lcd.raf = requestAnimationFrame(lcdLoop);
}
new IntersectionObserver(([e]) => { lcd.visible = e.isIntersecting; if (e.isIntersecting) kickLcd(); }).observe(lcd.canvas);
document.addEventListener('visibilitychange', kickLcd);
document.fonts?.load('10px Departure').then(() => { lcd.fontOk = true; kickLcd(); }).catch(() => {});

// Typing on the device runs the real model through the Ask view's form,
// so the answer gets the same receipt and lands in your receipt history.
function runOnDevice(prompt) {
  lcd.prompt = prompt; lcd.text = '';
  $('#prompt').value = prompt;
  setMode('think');
  $('#ask-form').requestSubmit();
}
$('#hero-ask').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#hero-prompt');
  const prompt = input.value.trim() || 'Once upon a time, there was a little dog';
  if (lcd.mode === 'think' || lcd.mode === 'talk') return;
  // Before the weights are checked, hold the sentence; it runs when they are.
  if (!lcd.ok) { lcd.queued = prompt; setMode('wait'); return; }
  runOnDevice(prompt);
});
addEventListener('seed:token', ({ detail }) => {
  if (!['think', 'talk'].includes(lcd.mode)) return;
  lcd.text = detail.text;
  if (lcd.mode !== 'talk') setMode('talk');
});
addEventListener('seed:done', ({ detail }) => {
  if (!['think', 'talk'].includes(lcd.mode)) return;
  lcd.text = detail.output;
  lcd.sr.textContent = `Swornet wrote: ${detail.output}`;
  setMode('said');
  if (detail.receipt) useReceipt(detail.receipt, 'Your receipt from SWORN-01');
});
// ---------- model events from app.js ----------
let modelReady = false;
function onProgress({ done, total }) {
  const now = performance.now();
  for (let i = lcd.done; i < done; i++) lcd.doneAt[i] = now + (i - lcd.done) * 90;
  lcd.total = total;
  lcd.done = done;
  lcd.sr.textContent = `Checking block ${done} of ${total}`;
  $('[data-spec-done]').textContent = done;
  $('[data-spec-total]').textContent = total;
  $('[data-spec-line]').textContent = 'Checking each block against its hash';
  kickLcd();
}
function onReady({ modelId, source, chain: c }) {
  if (lcd.done < lcd.total) onProgress({ done: lcd.total, total: lcd.total });
  modelReady = true;
  const st = $('[data-spec-state]');
  st.setAttribute('data-ok', '');
  st.lastElementChild.textContent = 'Verified';
  lcd.led.setAttribute('data-ok', '');
  $('[data-spec-line]').textContent = source === 'chain' ? 'from Robinhood Chain' : 'from this server';
  $$('[data-spec-model]').forEach((e) => { e.textContent = short(modelId, 8, 7); });
  const m = c?.models?.[modelId];
  $$('[data-spec-source]').forEach((e) => { e.textContent = source === 'chain' && m ? `Blocks ${fmt(m.fromBlock)}–${fmt(m.toBlock)}` : 'This server'; });
  $('[data-try-btn]').disabled = false;
  setExampleModel(modelId);
  if (lcd.ok) return;
  lcd.ok = true;
  // Let the last block land on screen before the egg appears.
  setTimeout(() => {
    lcd.okAt = performance.now();
    if (lcd.queued) { const q = lcd.queued; lcd.queued = null; runOnDevice(q); } else if (lcd.mode === 'boot') setMode('hatch');
  }, reduce.matches ? 0 : 700);
}
addEventListener('seed:progress', (e) => onProgress(e.detail));
addEventListener('seed:ready', (e) => onReady(e.detail));
addEventListener('seed:fallback', () => { $('[data-spec-line]').textContent = 'Chain unreachable. Loading the same weights from this server.'; });

// ---------- ticker: the track is doubled so the loop has no visible jump ----------
const tickerTrack = $('[data-ticker]');
const tickerCopy = tickerTrack.firstElementChild.cloneNode(true);
tickerCopy.setAttribute('aria-hidden', 'true');
tickerTrack.append(tickerCopy);

// ================= TRY IT: the real model, and what left the tab =================
const outEl = $('[data-out]');
const leakEl = $('[data-leak]');
const reqEl = $('[data-reqs]');
let lastPrompt = '';
let running = false;
let lastReceipt = null;

// The page's own network log. A prompt never goes into a request: the model
// runs in a worker that stops fetching once the weights are in. This counts
// requests and checks every URL for the words, so the claim can be watched.
const seen = new Set();
function decodeSafe(s) { try { return decodeURIComponent(s); } catch { return s; } }
function auditRequests() {
  const entries = performance.getEntriesByType('resource');
  for (const e of entries) seen.add(e.name + e.startTime);
  reqEl.textContent = fmt(seen.size);
  if (!lastPrompt) return;
  const needle = lastPrompt.toLowerCase();
  const leaks = entries.filter((e) => needle.length > 2 && decodeSafe(e.name.replace(/\+/g, ' ')).toLowerCase().includes(needle)).length;
  leakEl.textContent = leaks;
  leakEl.classList.toggle('ok', leaks === 0);
}

// The wire: one bar per request this tab made, tall for big transfers, so the
// weights download shows up as a wall and everything after it as a quiet trickle.
const wireEl = $('[data-wire]');
const wired = new Set();
const WIRE_MAX = 140;
function drawWire() {
  if (!wireEl) return;
  const needle = lastPrompt.toLowerCase();
  for (const e of performance.getEntriesByType('resource')) {
    const key = e.name + e.startTime;
    if (wired.has(key)) continue;
    wired.add(key);
    const bar = document.createElement('i');
    const size = e.transferSize || e.encodedBodySize || 300;
    bar.style.setProperty('--h', `${Math.round(18 + Math.min(82, Math.log2(1 + size / 256) * 9))}%`);
    const url = e.name.toLowerCase();
    bar.dataset.kind = /\/chunks\/|rpc|chain/.test(url) ? 'chain' : /\/api\//.test(url) ? 'api' : 'page';
    if (needle.length > 2 && decodeSafe(url.replace(/\+/g, ' ')).includes(needle)) bar.dataset.kind = 'leak';
    wireEl.append(bar);
  }
  while (wireEl.children.length > WIRE_MAX) wireEl.firstElementChild.remove();
}
if ('PerformanceObserver' in window) new PerformanceObserver(drawWire).observe({ type: 'resource', buffered: true });
drawWire();
if ('PerformanceObserver' in window) new PerformanceObserver(auditRequests).observe({ type: 'resource', buffered: true });
auditRequests();

function renderOut(text, busy) {
  const p = document.createElement('span');
  p.className = 'p';
  p.textContent = lastPrompt;
  outEl.replaceChildren(p, document.createTextNode(text));
  outEl.toggleAttribute('data-busy', busy);
}
$('[data-try-btn]').disabled = !window.seedState?.ready;
$('#try-ask').addEventListener('submit', (e) => {
  e.preventDefault();
  if (running) return;
  const prompt = $('#try-prompt').value.trim() || 'Once upon a time, there was a little dog';
  lastPrompt = prompt;
  running = true;
  $('[data-receipt]').hidden = true;
  renderOut('', true);
  const go = () => { $('#prompt').value = prompt; $('#ask-form').requestSubmit(); };
  if (modelReady) go();
  else {
    outEl.replaceChildren(Object.assign(document.createElement('span'), { className: 'muted', textContent: 'Still checking the weights. Your sentence runs as soon as all 16 blocks match.' }));
    addEventListener('seed:ready', () => { renderOut('', true); go(); }, { once: true });
  }
});
addEventListener('seed:token', ({ detail }) => { if (running) { lastPrompt = detail.prompt ?? lastPrompt; renderOut(detail.text, true); } });
addEventListener('seed:done', ({ detail }) => {
  if (!running) return;
  running = false;
  lastPrompt = detail.prompt ?? lastPrompt;
  renderOut(detail.output, false);
  auditRequests();
  if (detail.receipt) {
    lastReceipt = detail.receipt;
    $('[data-commit]').textContent = detail.commitment || '';
    $('[data-receipt]').hidden = false;
    useReceipt(detail.receipt, 'Your receipt from above');
  }
});
$('[data-copy-link]').addEventListener('click', () => {
  if (lastReceipt) copy(`${location.origin}${location.pathname}#r=${encodeReceipt(lastReceipt)}`, 'Replay link');
});

// ================= PROOF: a receipt that keeps checking itself =================
const tamperEl = $('[data-tamper]');
const verdictEl = $('[data-verdict]');
let tamperBase = null; // { receipt, commitment }
let tamperIsExample = true;
function exampleReceipt(model) {
  return {
    v: 1, model, prompt: 'The liberty of the individual',
    settings: { temperature: 0.7, topP: 0.9, repPenalty: 1.1, maxTokens: 96, seed: 42 },
    output: ' is the first principle of the state, and the whole of its law.',
    salt: '9c1e5a2b7f30d4e86a1c0b9f2e47d40a', at: 1797320000,
  };
}
function useReceipt(r, label) {
  tamperIsExample = label === 'Example receipt';
  tamperBase = { receipt: r, commitment: sha256(canonical(r)) };
  $('[data-tamper-src]').textContent = label;
  $('[data-c-orig]').textContent = tamperBase.commitment;
  tamperEl.value = JSON.stringify(r, null, 2);
  recheck();
}
function setExampleModel(modelId) {
  if (tamperIsExample) useReceipt(exampleReceipt(modelId), 'Example receipt');
}
function recheck() {
  let now = null;
  try { now = sha256(canonical(JSON.parse(tamperEl.value))); } catch { /* not JSON */ }
  $('[data-c-now]').textContent = now || 'not valid JSON';
  const ok = now === tamperBase.commitment;
  verdictEl.textContent = ok ? 'Match' : now ? 'No match' : 'Broken';
  verdictEl.toggleAttribute('data-bad', !ok);
}
tamperEl.addEventListener('input', recheck);
$('[data-tamper-reset]').addEventListener('click', () => {
  tamperEl.value = JSON.stringify(tamperBase.receipt, null, 2);
  recheck();
  tamperEl.focus();
});
useReceipt(exampleReceipt('99d27acd31afdc384fcd802d77724889d98b93d5fbb95e8b565791acb12bd664'), 'Example receipt');

// ---------- token ----------
let token = { launched: false };
function renderToken() {
  for (const pill of $$('[data-ca]')) {
    pill.hidden = false;
    pill.dataset.launched = String(token.launched);
    $('[data-ca-text]', pill).textContent = token.launched ? short(token.address, 6, 4) : 'Not launched yet';
    pill.setAttribute('aria-label', token.launched ? `Contract address ${token.address}, copy` : 'Token not launched yet');
  }
  const pons = token.launched && /^https:\/\//.test(token.pons || '') ? token.pons : null;
  for (const a of $$('[data-pons]')) { a.hidden = !pons; if (pons) a.href = pons; }
}
document.addEventListener('click', (e) => {
  const pill = e.target.closest('[data-ca]');
  if (pill && token.launched) copy(token.address, 'Contract address');
  const btn = e.target.closest('[data-copy]');
  if (btn) copy(btn.dataset.copy, btn.dataset.copyWhat || 'Address');
});

// ---------- explorer links and block number ----------
let chain = null;
async function loadChain() {
  chain = window.seedState?.ready?.chain || await getJSON('/dist/chain.json');
  if (!chain) return;
  for (const a of $$('[data-addr]')) a.href = `${chain.explorer}/address/${a.dataset.addr}`;
}
const tick = (key, text) => $$(`[data-tick="${key}"]`).forEach((e) => { e.textContent = text; });
async function readBlock() {
  if (!chain || !live()) return;
  try {
    const r = await fetch(chain.rpc, { method: 'POST', credentials: 'omit', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) });
    const j = await r.json();
    if (j.result) tick('block', fmt(parseInt(j.result, 16)));
  } catch { /* keep the last value */ }
}

// ---------- canvas helper ----------
function fit(canvas) {
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const { width, height } = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(width * dpr));
  const h = Math.max(1, Math.round(height * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: width, h: height };
}

// ---------- step chain: v0.1 as the first block, then one block per step trained in browsers ----------
const chainViz = { canvas: $('#stepchain'), steps: [], released: 600, start: 0, raf: 0, shown: false };
function drawChain(now) {
  const { ctx, w, h } = fit(chainViz.canvas);
  ctx.clearRect(0, 0, w, h);
  const t = !chainViz.shown ? 0 : reduce.matches ? 1 : Math.min(1, (now - chainViz.start) / 2200);
  const narrow = w < 560;
  const pad = narrow ? 18 : 32, gap = narrow ? 10 : 16;
  const bs = narrow ? 34 : Math.min(64, Math.max(44, w / 16));
  const gw = narrow ? 76 : 128, gh = gw;
  const baseY = h * 0.5;
  const steps = chainViz.steps;
  const room = Math.max(1, Math.floor((w - pad * 2 - gw - gap) / (bs + gap)));
  const shown = steps.slice(-room);
  const trimmed = steps.length > shown.length;
  const mono = (px, wgt = 500) => `${wgt} ${px}px "Plex Mono", ui-monospace, monospace`;

  const gx = pad, gy = baseY - gh / 2;
  const ge = easeOut(clamp01(t * 3));
  ctx.globalAlpha = ge;
  ctx.fillStyle = rgba(C.bone, 0.04); ctx.strokeStyle = rgba(C.bone, 0.85); ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.roundRect(gx, gy, gw, gh, 8); ctx.fill(); ctx.stroke();
  ctx.fillStyle = rgba(C.bone, 1); ctx.font = `400 ${narrow ? 20 : 28}px Departure, "Plex Mono", monospace`;
  ctx.fillText('V0.1', gx + 12, gy + (narrow ? 28 : 38));
  ctx.fillStyle = rgba(C.ash, 1); ctx.font = mono(narrow ? 9 : 11);
  ctx.fillText(`steps 0–${fmt(chainViz.released)}`, gx + 12, gy + gh - 14);
  ctx.globalAlpha = 1;

  const px = gx + gw + gap;
  if (trimmed) { ctx.fillStyle = rgba(C.ash, 0.8 * ge); ctx.font = mono(12); ctx.fillText('…', px - gap + 2, baseY + 4); }
  ctx.lineWidth = 1.2;
  shown.forEach((s, i) => {
    const k = easeOut(clamp01((t - 0.2 - (i / Math.max(shown.length, 1)) * 0.6) / 0.25));
    if (k <= 0) return;
    const x = px + i * (bs + gap), y = baseY - bs / 2;
    const prevRight = i === 0 ? gx + gw : x - gap;
    ctx.strokeStyle = rgba(C.amber, 0.5 * k);
    ctx.beginPath(); ctx.moveTo(prevRight, baseY); ctx.lineTo(prevRight + gap * k, baseY); ctx.stroke();
    const n = Math.min(8, s.contributors || 1);
    for (let j = 0; j < n; j++) {
      const nx = x + bs / 2 + (j - (n - 1) / 2) * Math.min(7, (bs + gap) / (n + 1));
      const ny = y - (narrow ? 26 : 38) - (j % 2) * 8;
      ctx.strokeStyle = rgba(C.ash, 0.3 * k);
      ctx.beginPath(); ctx.moveTo(nx, ny); ctx.lineTo(x + bs / 2, y); ctx.stroke();
      ctx.fillStyle = rgba(C.bone, 0.8 * k);
      ctx.fillRect(nx - 1.5, ny - 1.5, 3, 3);
    }
    ctx.save();
    ctx.globalAlpha = k;
    ctx.shadowColor = rgba(C.amber, 0.6); ctx.shadowBlur = 12;
    ctx.fillStyle = rgba(C.amber, 0.1); ctx.strokeStyle = rgba(C.amber, 0.95);
    ctx.beginPath(); ctx.roundRect(x, y + (1 - k) * 10, bs, bs, 5); ctx.fill(); ctx.stroke();
    ctx.restore();
    if (!narrow || i % 2 === 0) {
      ctx.fillStyle = rgba(C.ash, k); ctx.font = mono(narrow ? 9 : 10); ctx.textAlign = 'center';
      ctx.fillText(fmt(s.step), x + bs / 2, y + bs + 18);
      ctx.textAlign = 'left';
    }
  });
  if (!steps.length && t >= 1) {
    ctx.fillStyle = rgba(C.ash, 1); ctx.font = '15px Bricolage, sans-serif';
    ctx.fillText('No browser-trained steps yet. Yours could be the first.', gx + gw + gap * 2, baseY + 5);
  }
  chainViz.raf = t < 1 && chainViz.shown ? requestAnimationFrame(drawChain) : 0;
}
function kickChain() { if (!chainViz.raf) chainViz.raf = requestAnimationFrame(drawChain); }
new ResizeObserver(kickChain).observe(chainViz.canvas);
const chainIO = new IntersectionObserver(([e]) => {
  if (e.isIntersecting && !chainViz.shown) { chainViz.shown = true; chainViz.start = performance.now(); chainViz.raf = 0; kickChain(); }
}, { threshold: 0.3 });
chainIO.observe(chainViz.canvas);

// ---------- header background once scrolled ----------
addEventListener('scroll', () => { document.body.toggleAttribute('data-scrolled', scrollY > 8); }, { passive: true });

// ---------- menu sheet ----------
const menuBtn = $('#menu-btn'), sheet = $('#menu-sheet');
function setMenu(open) {
  sheet.hidden = !open;
  menuBtn.setAttribute('aria-expanded', String(open));
  if (open) $('a', sheet).focus();
}
menuBtn.addEventListener('click', () => setMenu(sheet.hidden));
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !sheet.hidden) { setMenu(false); menuBtn.focus(); } });
sheet.addEventListener('click', (e) => { if (e.target.closest('a')) setMenu(false); });

// ---------- landing nav: scroll without touching the hash ----------
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-scroll]');
  if (!a) return;
  e.preventDefault();
  const go = () => document.getElementById(a.dataset.scroll)?.scrollIntoView({ behavior: reduce.matches ? 'auto' : 'smooth', block: 'start' });
  if (onHome()) go();
  else { location.hash = 'home'; requestAnimationFrame(() => requestAnimationFrame(go)); }
});
addEventListener('seed:view', ({ detail }) => {
  setMenu(false);
  if (detail.name === 'home') kickLcd();
  if (detail.name === 'home') { refresh(); kickChain(); }
});

// ---------- live data ----------
async function refresh() {
  if (!onHome()) return;
  const [grow, hist, arena, holders, tok, x402] = await Promise.all([
    getJSON('/api/grow/state'), getJSON('/api/grow/history'), getJSON('/api/arena/state'),
    getJSON('/api/holders'), getJSON('/api/token'), getJSON('/api/x402/info'),
  ]);
  if (tok) { token = tok; renderToken(); }
  try { feedFrom({ grow, hist, arena }); } catch (e) { console.warn('feed', e); }

  const released = grow?.released ?? hist?.released ?? 600;
  const nowStep = grow?.step ?? hist?.points?.at(-1)?.step;
  if (nowStep !== undefined) {
    tick('step', fmt(nowStep));
    lcd.stats.step = fmt(nowStep);
    $('[data-g="step"]').textContent = fmt(nowStep);
    // Everything after the v0.1 release step was trained in browsers.
    $('[data-g="grown"]').textContent = fmt(Math.max(0, nowStep - released));
  }
  if (hist) {
    const grownPts = hist.points.filter((p) => p.grow && p.loss !== undefined);
    chainViz.steps = grownPts;
    chainViz.released = hist.released ?? released;
    const lastVal = [...hist.points].reverse().find((p) => p.val !== undefined);
    const val = (grow?.lastVal?.val ?? lastVal?.val)?.toFixed(3);
    $('[data-g="val"]').textContent = val ?? '–';
    tick('val', val ?? '–');
    if (val) lcd.stats.loss = val;
    const c = grow?.recent?.[0]?.contributors ?? grownPts.at(-1)?.contributors;
    $('[data-g="contrib"]').textContent = c ? fmt(c) : '–';
    kickChain();
  }

  if (arena?.ready) {
    tick('word', arena.target);
    $('[data-a="word"]').textContent = arena.target;
    const left = (ms) => { const m = Math.max(0, Math.round(ms / 60000)); return m >= 1 ? `${m} min` : 'under a minute'; };
    $('[data-a="phase"]').textContent = arena.phase === 'commit'
      ? `Entries close in ${left(arena.commitEndsAt - Date.now())}. ${arena.commits} sealed so far.`
      : 'Entries closed. Results are coming in.';
  } else {
    tick('word', 'resting');
    $('[data-a="word"]').textContent = '…';
    $('[data-a="phase"]').textContent = 'The arena is resting.';
  }

  if (x402?.resources) {
    const s = x402.resources.find((r) => r.path.endsWith('/seed'));
    if (s) $$('[data-x402-seed]').forEach((e) => { e.textContent = String(Number(s.price) / 1e6); });
  }

  const hs = $('[data-h-state]');
  if (holders?.enabled) hs.textContent = 'Live now. Lock tokens to join the holder group, then vote and claim passes without showing your wallet.';
  else if (token.launched) {
    hs.textContent = 'The token is live. The holder contracts deploy next, and this section switches on when they do.';
    const t = $('[data-hw-title]'), l = $('[data-hw-lede]');
    if (t) t.textContent = 'The token is live. The holder layer deploys next.';
    if (l) l.textContent = 'Everything below is built and tested. It switches on as soon as the holder contracts are deployed:';
  }
}

// ---------- right now: a feed built from public numbers changing ----------
const feedEl = $('[data-feed]');
const feedState = { step: null, accepted: null, round: null, commits: null, seeded: false };
const clock = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function pushFeed(kind, parts, { at = clock(), merge = false } = {}) {
  $('.feed-empty', feedEl)?.remove();
  const top = feedEl.firstElementChild;
  let li = merge && top?.dataset.kind === kind ? top : null;
  if (!li) {
    li = document.createElement('li');
    li.dataset.kind = kind;
    li.setAttribute('data-new', '');
    feedEl.prepend(li);
    requestAnimationFrame(() => requestAnimationFrame(() => li.removeAttribute('data-new')));
    while (feedEl.children.length > 7) feedEl.lastElementChild.remove();
  }
  const time = document.createElement('time');
  time.textContent = at;
  const tag = document.createElement('span');
  tag.className = 'feed-tag';
  tag.textContent = kind === 'step' || kind === 'slots' ? 'Grow' : kind === 'arena' || kind === 'word' ? 'Arena' : 'Chain';
  const text = document.createElement('p');
  for (const p of parts) {
    if (typeof p === 'string') text.append(p);
    else { const b = document.createElement('b'); b.textContent = p.b; text.append(b); }
  }
  li.replaceChildren(time, tag, text);
}
function feedFrom({ grow, hist, arena }) {
  if (!feedState.seeded && (hist || arena?.ready)) {
    feedState.seeded = true;
    // Start with what already happened, oldest first so the newest ends on top.
    const grown = (hist?.points || []).filter((p) => p.grow && (!grow || p.step <= grow.step)).slice(-3);
    for (const p of grown) pushFeed('step', ['Step ', { b: fmt(p.step) }, ` landed. ${p.contributors || 'Several'} browsers computed it${Number.isFinite(p.loss) ? `, loss ${p.loss.toFixed(3)}` : ''}.`], { at: 'earlier' });
    if (arena?.ready) pushFeed('word', ['This hour\'s word is ', { b: arena.target }, `. ${arena.commits} ${arena.commits === 1 ? 'prompt' : 'prompts'} sealed so far.`], { at: 'this hour' });
  } else {
    if (grow && feedState.step !== null && grow.step > feedState.step) {
      for (let s = feedState.step + 1; s <= grow.step; s++) pushFeed('step', ['Step ', { b: fmt(s) }, ' landed. Every slot agreed to the last bit.']);
    } else if (grow && feedState.accepted !== null && grow.accepted > feedState.accepted) {
      pushFeed('slots', [{ b: `${grow.accepted} of ${grow.batch}` }, ` slots verified for step ${fmt(grow.step + 1)}.`], { merge: true });
    }
    if (arena?.ready && feedState.round !== null && arena.round !== feedState.round) {
      pushFeed('word', ['New word drawn: ', { b: arena.target }, '. Entries are open.']);
    } else if (arena?.ready && feedState.commits !== null && arena.commits > feedState.commits) {
      const d = arena.commits - feedState.commits;
      pushFeed('arena', [`${d === 1 ? 'Someone sealed a prompt' : `${d} prompts sealed`} for `, { b: arena.target }, `. ${arena.commits} in this round.`]);
    }
  }
  if (grow) { feedState.step = grow.step; feedState.accepted = grow.accepted; }
  if (arena?.ready) { feedState.round = arena.round; feedState.commits = arena.commits; }
}
async function pollFeed() {
  if (!live()) return;
  const [grow, arena] = await Promise.all([getJSON('/api/grow/state'), getJSON('/api/arena/state')]);
  feedFrom({ grow, arena });
}

if (window.seedState?.progress) onProgress(window.seedState.progress);
if (window.seedState?.ready) onReady(window.seedState.ready);
kickLcd();

(async () => {
  renderToken();
  await loadChain();
  refresh();
  readBlock();
  setInterval(() => { if (live()) refresh(); }, 60_000);
  setInterval(readBlock, 12_000);
  setInterval(pollFeed, 15_000);
  document.addEventListener('visibilitychange', () => { if (live()) { refresh(); readBlock(); } });
})();

// ---------- v0.1 on Bitcoin: which pieces are in a block ----------
// Asked of this site's own server, which reads the block explorers, so the
// browser never contacts one.
(async () => {
  const cells = $$('[data-btc-state]');
  if (!cells.length) return;
  const s = await getJSON('/api/btc-status');
  if (!s?.pieces?.length) return;
  const byTx = new Map(s.pieces.map((p) => [p.txid, p]));
  let inBlock = 0;
  for (const cell of cells) {
    const p = byTx.get(cell.dataset.btcState);
    if (!p || p.confirmed === null) continue;
    if (p.confirmed) {
      inBlock++;
      cell.dataset.ok = '';
      cell.textContent = `block ${fmt(p.height)}`;
      const deep = s.tip && p.height ? s.tip - p.height + 1 : 0;
      cell.title = [p.time ? new Date(p.time * 1000).toUTCString() : '', deep ? `${fmt(deep)} confirmations` : '', p.size ? `${fmt(p.size)} bytes` : ''].filter(Boolean).join(', ');
    } else {
      cell.textContent = 'waiting for a block';
    }
  }
  const count = $('[data-btc-count]');
  count.textContent = `${inBlock} of ${s.pieces.length} pieces in a Bitcoin block${s.tip ? `, tip ${fmt(s.tip)}` : ''}`;
  count.hidden = false;
})();
