// The "where it lives" section: Swornet's weights drawn as a terrain, and a
// panel that lists the 16 weight blocks as this tab checks them.
//
// Each block becomes three ridges of the field. A point's height is the mean
// |weight| of the bytes under it, so the shape is the model itself, not noise.
// A block stays flat and grey until its hash has been checked, then rises.

import { cellStats } from './cells.js';
import { reduce, easeOut, clamp01 } from './util.js';

const COLS = 176, ROWS_PER_BLOCK = 6, BLOCKS = 16;
const FOLD_C = 2, FOLD_R = 2;                       // fold cells so the mesh stays readable
const GC = COLS / FOLD_C, GR_PER = ROWS_PER_BLOCK / FOLD_R, GR = GR_PER * BLOCKS;
const RISE_MS = 900;

const canvas = document.querySelector('[data-terrain]');
const hud = document.querySelector('[data-hud]');
const hudDone = document.querySelector('[data-hud-done]');

const heights = new Float32Array(GC * GR);          // raw folded means
const risen = new Array(BLOCKS).fill(-1);           // start time of each block's rise, -1 = not checked
let lo = Infinity, hi = -Infinity, raf = 0, seen = false;
const pending = new Array(BLOCKS).fill(false);      // checked, waiting for the section to scroll into view

// ---- the panel of 16 blocks ----
const tiles = [];
if (hud) {
  for (let i = 0; i < BLOCKS; i++) {
    const li = document.createElement('li');
    const b = document.createElement('b'); b.textContent = String(i).padStart(2, '0');
    const code = document.createElement('code'); code.textContent = 'waiting';
    const dot = document.createElement('i');
    li.append(b, code, dot);
    hud.append(li);
    tiles.push({ li, code });
  }
}
const short = (h) => `${h.slice(0, 8)}…${h.slice(-4)}`;
function markTile(i) {
  const t = tiles[i];
  if (!t || t.li.dataset.ok !== undefined) return;
  t.li.dataset.ok = '';
  if (t.code.textContent === 'waiting') t.code.textContent = 'hash matches';
  if (hudDone) hudDone.textContent = String(tiles.filter((x) => x.li.dataset.ok !== undefined).length);
}
function nameTiles(manifest) {
  // A release with more than 16 pieces groups consecutive pieces per tile
  // (as app.js does); the tile shows its first piece's hash and lists the rest.
  const chunks = manifest?.weights?.chunks || [];
  const per = Math.max(1, Math.ceil(chunks.length / BLOCKS));
  tiles.forEach((t, i) => {
    const run = chunks.slice(i * per, (i + 1) * per).filter((c) => c.sha256);
    if (!run.length) return;
    t.code.textContent = short(run[0].sha256);
    t.code.title = run.length === 1 ? run[0].sha256
      : `Pieces ${i * per}–${i * per + run.length - 1}, each checked against its own hash:\n${run.map((c) => c.sha256).join('\n')}`;
  });
}

// ---- the field ----
function addPiece(i, piece) {
  if (!piece || i < 0 || i >= BLOCKS || pending[i]) return;
  const s = cellStats(piece);
  const vals = [];
  for (let gr = 0; gr < GR_PER; gr++) {
    for (let gc = 0; gc < GC; gc++) {
      let m = 0;
      for (let dr = 0; dr < FOLD_R; dr++) for (let dc = 0; dc < FOLD_C; dc++) {
        m += s.mean[(gr * FOLD_R + dr) * COLS + gc * FOLD_C + dc];
      }
      m /= FOLD_R * FOLD_C;
      heights[(i * GR_PER + gr) * GC + gc] = m;
      vals.push(m);
    }
  }
  // Soften the field: average each point with its neighbours in the block.
  const base = i * GR_PER * GC, tmp = Float32Array.from(heights.subarray(base, base + GR_PER * GC));
  for (let gr = 0; gr < GR_PER; gr++) for (let gc = 0; gc < GC; gc++) {
    let m = 0, n = 0;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -2; dc <= 2; dc++) {
      const r2 = gr + dr, c2 = gc + dc;
      if (r2 < 0 || r2 >= GR_PER || c2 < 0 || c2 >= GC) continue;
      m += tmp[r2 * GC + c2]; n++;
    }
    heights[base + gr * GC + gc] = vals[gr * GC + gc] = m / n;
  }
  vals.sort((a, b) => a - b);
  lo = Math.min(lo, vals[Math.floor(vals.length * 0.04)]);
  hi = Math.max(hi, vals[Math.floor(vals.length * 0.985)]);
  pending[i] = true;
  if (seen) rise(i, 0);
  markTile(i);
  kick();
}

function rise(i, delay) {
  if (!pending[i] || risen[i] >= 0) return;
  risen[i] = reduce.matches ? 0 : performance.now() + delay;
}

function kick() { if (!raf && canvas) raf = requestAnimationFrame(draw); }

function draw(now) {
  raf = 0;
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const { width: W, height: H } = canvas.getBoundingClientRect();
  if (!W || !H) return;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const narrow = W < 960;
  const cx = narrow ? W * 0.5 : W * 0.7;
  const nearW = narrow ? W * 1.6 : W * 1.05;
  const top = H * 0.3, bottom = H * 1.04, lift = H * (narrow ? 0.12 : 0.2);
  const K = 2.6, sFar = 1 / (1 + K);
  const span = hi > lo ? hi - lo : 1;
  let animating = false;

  // Project every point once.
  const px = new Float32Array(GC * GR), py = new Float32Array(GC * GR), on = new Float32Array(GR);
  for (let r = 0; r < GR; r++) {
    const block = Math.floor(r / GR_PER);
    let t = 0;
    if (risen[block] >= 0) {
      const p = risen[block] === 0 ? 1 : clamp01((now - risen[block]) / RISE_MS);
      if (p < 1) animating = true;
      t = easeOut(p);
    }
    on[r] = t;
    const z = 1 - r / (GR - 1);                       // 1 far, 0 near
    const s = 1 / (1 + z * K), u = (s - sFar) / (1 - sFar);
    const yBase = top + (bottom - top) * u;
    for (let c = 0; c < GC; c++) {
      const k = r * GC + c;
      const h = t ? Math.pow(clamp01((heights[k] - lo) / span), 1.35) * t : 0;
      px[k] = cx + (c / (GC - 1) - 0.5) * nearW * s;
      py[k] = yBase - h * lift * s;
    }
  }

  // Ridges (rows), then cross lines (every other column), then vertex dots.
  ctx.lineWidth = 1;
  for (let r = 0; r < GR; r++) {
    const z = 1 - r / (GR - 1), t = on[r];
    ctx.strokeStyle = t ? `rgba(255,173,51,${(0.1 + 0.55 * (1 - z)) * (0.35 + 0.65 * t)})` : `rgba(120,110,96,${0.05 + 0.12 * (1 - z)})`;
    ctx.beginPath();
    for (let c = 0; c < GC; c++) { const k = r * GC + c; c ? ctx.lineTo(px[k], py[k]) : ctx.moveTo(px[k], py[k]); }
    ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(255,173,51,0.07)';
  for (let c = 0; c < GC; c += 2) {
    ctx.beginPath();
    for (let r = 0; r < GR; r++) { const k = r * GC + c; r ? ctx.lineTo(px[k], py[k]) : ctx.moveTo(px[k], py[k]); }
    ctx.stroke();
  }
  for (let r = 0; r < GR; r++) {
    if (!on[r]) continue;
    const z = 1 - r / (GR - 1);
    ctx.fillStyle = `rgba(255,220,160,${(0.15 + 0.6 * (1 - z)) * on[r]})`;
    const d = 1 + 1.2 * (1 - z);
    for (let c = 0; c < GC; c += 2) { const k = r * GC + c; ctx.fillRect(px[k] - d / 2, py[k] - d / 2, d, d); }
  }
  if (animating) raf = requestAnimationFrame(draw);
}

if (canvas) {
  new ResizeObserver(() => kick()).observe(canvas);
  new IntersectionObserver((entries, io) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    seen = true; io.disconnect();
    for (let i = 0; i < BLOCKS; i++) rise(i, i * 70);
    kick();
  }, { threshold: 0.2 }).observe(canvas);
}

addEventListener('seed:progress', ({ detail }) => addPiece(detail.done - 1, detail.piece));
addEventListener('seed:ready', ({ detail }) => {
  (window.seedState.pieces || []).forEach((p, i) => addPiece(i, p));
  nameTiles(detail.manifest);
});
(window.seedState?.pieces || []).forEach((p, i) => addPiece(i, p));
if (window.seedState?.ready) nameTiles(window.seedState.ready.manifest);
kick();
