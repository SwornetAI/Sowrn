// The hero's field: sixteen contour rings around SWORN-01, one per weight block.
// A ring stays flat and grey until its block's hash matches; then it takes the
// shape of that block's bytes (mean |weight| around the ring) and turns ice.
// Each check sends a few ice sparks into the device. Every word Swornet writes
// sends one amber wave out. Nothing moves unless something happened.
import { reduce, easeOut, clamp01 } from './util.js';

const hero = document.querySelector('.hero');
const target = document.querySelector('.device .screen');

const BLOCKS = 16, SEG = 144, RISE_MS = 1100;
const ICE = [143, 216, 255], AMBER = [255, 173, 51], BONE = [241, 236, 226];
const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`;

if (hero && target) {
  const canvas = document.createElement('canvas');
  canvas.className = 'field';
  canvas.setAttribute('aria-hidden', 'true');
  hero.prepend(canvas);
  const ctx = canvas.getContext('2d');

  const shape = Array.from({ length: BLOCKS }, () => null); // Float32Array(SEG) in 0..1 once checked
  const risenAt = new Array(BLOCKS).fill(-1);
  const sparks = [];
  const waves = [];
  let geo = null, raf = 0, visible = true, lastWave = 0;

  // A block's profile: the mean |int8| of the bytes under each slice of the ring,
  // normalised to the block's own range and lightly smoothed so it reads as terrain.
  function profile(bytes) {
    const out = new Float32Array(SEG);
    const per = Math.max(1, Math.floor(bytes.length / SEG));
    for (let i = 0; i < SEG; i++) {
      let s = 0;
      const a = i * per, b = Math.min(bytes.length, a + per);
      for (let j = a; j < b; j++) { const v = bytes[j] > 127 ? bytes[j] - 256 : bytes[j]; s += v < 0 ? -v : v; }
      out[i] = s / Math.max(1, b - a);
    }
    let lo = Infinity, hi = -Infinity;
    for (const v of out) { if (v < lo) lo = v; if (v > hi) hi = v; }
    const sm = new Float32Array(SEG);
    for (let i = 0; i < SEG; i++) {
      const v = (out[(i - 1 + SEG) % SEG] + out[i] * 2 + out[(i + 1) % SEG]) / 4;
      sm[i] = hi > lo ? (v - lo) / (hi - lo) : 0.5;
    }
    return sm;
  }

  function measure() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const hr = hero.getBoundingClientRect();
    const tr = target.getBoundingClientRect();
    const w = hr.width, h = hr.height;
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(h * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cx = tr.left - hr.left + tr.width / 2, cy = tr.top - hr.top + tr.height / 2;
    const r0 = Math.max(tr.width, tr.height) * 0.72;
    const far = Math.max(Math.hypot(cx, cy), Math.hypot(w - cx, cy), Math.hypot(cx, h - cy), Math.hypot(w - cx, h - cy));
    const r1 = Math.max(r0 + 160, far * 0.92);
    geo = { w, h, cx, cy, r0, r1, gap: (r1 - r0) / BLOCKS };
  }

  function ringPath(k, rise) {
    const { cx, cy, r0, gap } = geo;
    const base = r0 + gap * (k + 0.5);
    const amp = gap * 1.25 * rise;
    const prof = shape[k];
    ctx.beginPath();
    for (let i = 0; i <= SEG; i++) {
      const a = (i / SEG) * Math.PI * 2 + k * 0.37;
      const r = base + (prof ? (prof[i % SEG] - 0.5) * amp : 0);
      const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.closePath();
  }

  function draw(now) {
    raf = 0;
    if (!geo) measure();
    const { w, h, cx, cy, r0, r1 } = geo;
    ctx.clearRect(0, 0, w, h);
    let busy = false;

    for (let k = 0; k < BLOCKS; k++) {
      const fade = 1 - Math.pow(k / BLOCKS, 1.6) * 0.75;
      const t = risenAt[k] < 0 ? 0 : reduce.matches ? 1 : clamp01((now - risenAt[k]) / RISE_MS);
      if (t > 0 && t < 1) busy = true;
      const rise = easeOut(t);
      ringPath(k, rise);
      ctx.lineWidth = 1;
      if (risenAt[k] < 0) { ctx.strokeStyle = rgba(BONE, 0.05 * fade); ctx.stroke(); continue; }
      // a flash of ice as the ring rises, then a steady line
      ctx.strokeStyle = rgba(ICE, (0.16 + 0.5 * (1 - rise)) * fade);
      ctx.stroke();
    }

    for (let i = waves.length - 1; i >= 0; i--) {
      const t = (now - waves[i]) / 1500;
      if (t >= 1) { waves.splice(i, 1); continue; }
      busy = true;
      const r = r0 + (r1 - r0) * easeOut(t);
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = rgba(AMBER, 0.42 * (1 - t));
      ctx.stroke();
    }

    for (let i = sparks.length - 1; i >= 0; i--) {
      const s = sparks[i];
      const t = (now - s.at) / s.ms;
      if (t >= 1) { sparks.splice(i, 1); continue; }
      if (t < 0) { busy = true; continue; }
      busy = true;
      const e = easeOut(t), e0 = easeOut(Math.max(0, t - 0.12));
      const r = s.r * (1 - e), rt = s.r * (1 - e0);
      const x = cx + Math.cos(s.a) * r, y = cy + Math.sin(s.a) * r;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(s.a) * rt, cy + Math.sin(s.a) * rt);
      ctx.lineTo(x, y);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = rgba(ICE, 0.55 * (1 - t));
      ctx.stroke();
      ctx.fillStyle = rgba(ICE, 0.95 * (1 - t * 0.6));
      ctx.fillRect(x - 1.5, y - 1.5, 3, 3);
    }

    if (busy && visible) raf = requestAnimationFrame(draw);
  }
  const kick = () => { if (!raf) raf = requestAnimationFrame(draw); };

  function rise(k, bytes) {
    if (k < 0 || k >= BLOCKS || risenAt[k] >= 0) return;
    if (bytes?.length) shape[k] = profile(bytes);
    risenAt[k] = performance.now();
    if (!reduce.matches && geo) {
      const base = geo.r0 + geo.gap * (k + 0.5);
      for (let i = 0; i < 9; i++) {
        sparks.push({ a: Math.random() * Math.PI * 2, r: base + geo.gap * 2, at: risenAt[k] + i * 40, ms: 760 + Math.random() * 300 });
      }
    }
    kick();
  }

  addEventListener('seed:progress', ({ detail }) => rise(detail.done - 1, detail.piece));
  addEventListener('seed:ready', () => { (window.seedState?.pieces || []).forEach((p, i) => rise(i, p)); });
  addEventListener('seed:token', () => {
    if (reduce.matches || document.body.dataset.view !== 'home') return;
    const now = performance.now();
    if (now - lastWave < 220) return;
    lastWave = now;
    waves.push(now);
    kick();
  });
  addEventListener('seed:view', ({ detail }) => { if (detail.name === 'home') { geo = null; kick(); } });

  new ResizeObserver(() => { geo = null; kick(); }).observe(hero);
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) kick(); }).observe(hero);
  // The device animates in; measure again once it has settled.
  setTimeout(() => { geo = null; kick(); }, 1200);

  (window.seedState?.pieces || []).forEach((p, i) => p && rise(i, p));
  kick();
}
