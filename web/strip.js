// Page strips: every app page opens on a slice of Swornet's own weights, drawn
// from the bytes this browser just checked. Each page shows a different block
// (the model page shows all sixteen), so the pages share one picture without
// repeating it.

import { cellStats } from './cells.js';
import { reduce, fmt, clamp01, easeOut } from './util.js';

const COLS = 176, ROWS_PER_BLOCK = 6;
const AMBER = [255, 173, 51], EMBER = [216, 67, 28], ASH = [64, 58, 50];
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

// One value per column: the six rows of a block folded together.
function columnsOf(piece) {
  const s = cellStats(piece);
  const mean = new Float32Array(COLS), signed = new Float32Array(COLS);
  for (let c = 0; c < COLS; c++) {
    let m = 0, g = 0;
    for (let r = 0; r < ROWS_PER_BLOCK; r++) { m += s.mean[r * COLS + c]; g += s.signed[r * COLS + c]; }
    mean[c] = m / ROWS_PER_BLOCK; signed[c] = g / ROWS_PER_BLOCK;
  }
  return { mean, signed };
}

const strips = [...document.querySelectorAll('canvas.strip')].map((canvas) => ({
  canvas,
  view: canvas.closest('.view')?.id.replace('view-', ''),
  blocks: canvas.dataset.block === 'all' ? [...Array(16).keys()] : [Number(canvas.dataset.block)],
  cap: canvas.parentElement.querySelector('[data-strip-cap]'),
  start: 0, raf: 0, hover: -1, total: COLS,
}));
const cols = [];

function draw(s, now) {
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const { width: w, height: h } = s.canvas.getBoundingClientRect();
  if (!w || !h) { s.raf = 0; return; }
  const W = Math.round(w * dpr), H = Math.round(h * dpr);
  if (s.canvas.width !== W || s.canvas.height !== H) { s.canvas.width = W; s.canvas.height = H; }
  const ctx = s.canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // Columns across the page: one block stretched, or all sixteen side by side.
  const data = s.blocks.map((b) => cols[b]);
  const per = s.blocks.length === 1 ? COLS : Math.floor(COLS / 4);
  const total = per * s.blocks.length;
  s.total = total;
  const gap = 1;
  const bw = Math.max(1, w / total - gap);
  const t = reduce.matches ? 1 : clamp01((now - s.start) / 1400);
  // Scale to this strip's own range so every page gets a full skyline.
  let lo = Infinity, hi = -Infinity;
  for (const d of data) if (d) for (const m of d.mean) { if (m < lo) lo = m; if (m > hi) hi = m; }
  const span = Math.max(1e-3, hi - lo);
  let pending = false;
  for (let i = 0; i < total; i++) {
    const d = data[Math.floor(i / per)];
    const x = (i / total) * w;
    if (!d) { ctx.fillStyle = 'rgba(64,58,50,0.35)'; ctx.fillRect(x, h - 2, bw, 2); pending = true; continue; }
    const c = s.blocks.length === 1 ? i : (i % per) * 4;
    const m = d.mean[c], g = d.signed[c];
    const k = easeOut(clamp01((t - (i / total) * 0.45) / 0.55));
    const lift = Math.pow(clamp01((m - lo) / span), 1.6);
    const bh = Math.max(2, (0.04 + 0.96 * lift) * h * k);
    const tone = clamp01(0.5 + g / 14);
    const col = lift < 0.1 ? ASH : mix(EMBER, AMBER, tone);
    const grad = ctx.createLinearGradient(0, h - bh, 0, h);
    grad.addColorStop(0, `rgba(${col},${0.45 + 0.55 * lift})`);
    grad.addColorStop(1, `rgba(${col},0.08)`);
    ctx.fillStyle = grad;
    ctx.fillRect(x, h - bh, bw, bh);
    if (lift > 0.5) { ctx.fillStyle = `rgba(${mix(col, [255, 240, 210], 0.5)},${k})`; ctx.fillRect(x, h - bh, bw, 2); }
    if (i === s.hover) {
      ctx.fillStyle = 'rgba(241,236,226,0.10)'; ctx.fillRect(x - 1, 0, bw + 2, h);
      ctx.fillStyle = 'rgba(241,236,226,0.95)'; ctx.fillRect(x, h - bh, bw, bh);
    }
  }
  s.raf = t < 1 && !pending ? requestAnimationFrame((n) => draw(s, n)) : 0;
}

function caption(s) {
  if (!s.cap) return;
  const man = window.seedState?.ready?.manifest;
  const ver = man ? ` v${man.version.replace(/\.0$/, '')}` : '';
  if (s.blocks.length > 1) { s.cap.textContent = `All 16 blocks of Swornet${ver}, one column for every few thousand bytes, as this browser checked them.`; return; }
  const b = s.blocks[0];
  // A block is one 64 KB piece (v0.1) or a run of them (bigger releases).
  const span = Math.ceil((man?.weights?.chunks?.length || 16) / 16) * 65536;
  const from = b * span;
  const to = Math.min(man?.weights?.bytes ?? Infinity, from + span) - 1;
  s.cap.textContent = cols[b]
    ? `Block ${String(b + 1).padStart(2, '0')} of Swornet's weights, bytes ${fmt(from)} to ${fmt(to)}, checked by this browser a moment ago.`
    : `Block ${String(b + 1).padStart(2, '0')} of Swornet's weights. Waiting for its hash to match.`;
}

// Pointing at a column reads it out in the caption.
function readout(s) {
  if (s.hover < 0) { caption(s); return; }
  const per = s.blocks.length === 1 ? COLS : Math.floor(COLS / 4);
  const b = s.blocks[Math.floor(s.hover / per)];
  const d = cols[b];
  if (!d || !s.cap) return;
  const c = s.blocks.length === 1 ? s.hover : (s.hover % per) * 4;
  s.cap.textContent = `Block ${String(b + 1).padStart(2, '0')}, column ${c + 1} of ${COLS}: average |weight| ${d.mean[c].toFixed(1)} of 127, leaning ${d.signed[c] >= 0 ? 'positive' : 'negative'}.`;
}
for (const s of strips) {
  s.canvas.addEventListener('pointermove', (e) => {
    const r = s.canvas.getBoundingClientRect();
    const i = Math.max(0, Math.min(s.total - 1, Math.floor(((e.clientX - r.left) / r.width) * s.total)));
    if (i === s.hover) return;
    s.hover = i; readout(s);
    if (!s.raf) s.raf = requestAnimationFrame((n) => draw(s, n));
  });
  s.canvas.addEventListener('pointerleave', () => {
    s.hover = -1; readout(s);
    if (!s.raf) s.raf = requestAnimationFrame((n) => draw(s, n));
  });
}

function play(s, animate) {
  cancelAnimationFrame(s.raf);
  s.start = animate ? performance.now() : -1e9;
  caption(s);
  s.raf = requestAnimationFrame((n) => draw(s, n));
}

function current() { return document.body.dataset.view; }

function addPiece(i, piece) {
  if (!piece || cols[i]) return;
  cols[i] = columnsOf(piece);
  for (const s of strips) if (s.blocks.includes(i)) play(s, s.view === current());
}

addEventListener('seed:progress', ({ detail }) => addPiece(detail.done - 1, detail.piece));
addEventListener('seed:ready', () => (window.seedState.pieces || []).forEach((p, i) => addPiece(i, p)));
addEventListener('seed:view', ({ detail }) => {
  for (const s of strips) if (s.view === detail.name) play(s, true);
});
new ResizeObserver(() => { for (const s of strips) if (s.view === current()) play(s, false); })
  .observe(document.body);
(window.seedState?.pieces || []).forEach((p, i) => addPiece(i, p));
for (const s of strips) { caption(s); if (s.view === current()) play(s, true); }
