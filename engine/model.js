// A small Llama-style decoder: RMSNorm, rotary positions, SwiGLU, tied
// embeddings. All parameters live in one Float32Array so they can be
// hashed, shared between threads and chunked for on-chain storage.

import { exp, sin, cos } from './math.js';
import { mulberry32 } from './rng.js';

// v0.1 is deliberately small (~1M parameters): it is the seed that
// holders grow. Larger configs come with later versions.
export const DEFAULT_CONFIG = {
  vocab: 1024,
  dim: 128,
  layers: 4,
  heads: 4,
  ffn: 384,
  ctx: 256,
  ropeTheta: 10000,
  eps: 1e-5,
};

export function layout(cfg) {
  const { vocab: V, dim: D, layers: L, ffn: F } = cfg;
  const slots = {};
  let off = 0;
  const add = (name, size) => { slots[name] = [off, size]; off += size; };
  add('emb', V * D);
  for (let l = 0; l < L; l++) {
    add(`l${l}.rms1`, D);
    add(`l${l}.wq`, D * D);
    add(`l${l}.wk`, D * D);
    add(`l${l}.wv`, D * D);
    add(`l${l}.wo`, D * D);
    add(`l${l}.rms2`, D);
    add(`l${l}.w1`, F * D);
    add(`l${l}.w3`, F * D);
    add(`l${l}.w2`, D * F);
  }
  add('rmsf', D);
  return { slots, total: off };
}

// Deterministic init: uniform with the variance of N(0, std).
export function initParams(cfg, seed = 42) {
  const { slots, total } = layout(cfg);
  const p = new Float32Array(total);
  const rng = mulberry32(seed);
  const std = 0.02;
  const outStd = std / Math.sqrt(2 * cfg.layers);
  for (const [name, [off, size]] of Object.entries(slots)) {
    if (name.endsWith('rms1') || name.endsWith('rms2') || name === 'rmsf') {
      p.fill(1, off, off + size);
      continue;
    }
    const s = name.endsWith('.wo') || name.endsWith('.w2') ? outStd : std;
    const a = Math.sqrt(3) * s;
    for (let i = 0; i < size; i++) p[off + i] = (rng() * 2 - 1) * a;
  }
  return p;
}

export function ropeTables(cfg) {
  const hd = cfg.dim / cfg.heads;
  const half = hd / 2;
  // ln(10000) as a constant keeps the tables identical on every machine.
  if ((cfg.ropeTheta ?? 10000) !== 10000) throw new Error('only ropeTheta 10000 is supported');
  const lnTheta = 9.210340371976184;
  const c = new Float32Array(cfg.ctx * half);
  const s = new Float32Array(cfg.ctx * half);
  for (let i = 0; i < half; i++) {
    const freq = exp(-((2 * i) / hd) * lnTheta);
    for (let pos = 0; pos < cfg.ctx; pos++) {
      c[pos * half + i] = cos(pos * freq);
      s[pos * half + i] = sin(pos * freq);
    }
  }
  return { cos: c, sin: s, half, hd };
}

// Dot product with four running sums, combined as (s0 + s1) + (s2 + s3).
// This order is part of the arithmetic contract.
export function dot(a, ao, b, bo, n) {
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
  let i = 0;
  for (; i + 3 < n; i += 4) {
    s0 += a[ao + i] * b[bo + i];
    s1 += a[ao + i + 1] * b[bo + i + 1];
    s2 += a[ao + i + 2] * b[bo + i + 2];
    s3 += a[ao + i + 3] * b[bo + i + 3];
  }
  for (; i < n; i++) s0 += a[ao + i] * b[bo + i];
  return (s0 + s1) + (s2 + s3);
}

// y[i] = sum_j W[i, j] x[j]; W stored row-major at p[wOff].
export function matvec(p, wOff, rows, cols, x, xOff, y, yOff) {
  for (let i = 0; i < rows; i++) y[yOff + i] = dot(p, wOff + i * cols, x, xOff, cols);
}

export function rmsnorm(x, xOff, p, wOff, D, eps, y, yOff) {
  let ss = 0;
  for (let i = 0; i < D; i++) ss += x[xOff + i] * x[xOff + i];
  const inv = 1 / Math.sqrt(ss / D + eps);
  for (let i = 0; i < D; i++) y[yOff + i] = x[xOff + i] * inv * p[wOff + i];
  return inv;
}

export function applyRope(v, off, pos, rope, heads) {
  const { half, hd } = rope;
  for (let h = 0; h < heads; h++) {
    const base = off + h * hd;
    for (let i = 0; i < half; i++) {
      const c = rope.cos[pos * half + i], s = rope.sin[pos * half + i];
      const a = v[base + 2 * i], b = v[base + 2 * i + 1];
      v[base + 2 * i] = a * c - b * s;
      v[base + 2 * i + 1] = a * s + b * c;
    }
  }
}

// Single-token inference with a KV cache.
export class Model {
  constructor(cfg, params) {
    this.cfg = cfg;
    this.p = params;
    this.slots = layout(cfg).slots;
    this.rope = ropeTables(cfg);
    const { dim: D, ffn: F, layers: L, ctx: T, vocab: V } = cfg;
    this.x = new Float32Array(D);
    this.h = new Float32Array(D);
    this.q = new Float32Array(D);
    this.att = new Float32Array(D);
    this.tmp = new Float32Array(D);
    this.a = new Float32Array(F);
    this.b = new Float32Array(F);
    this.scores = new Float64Array(T);
    this.logits = new Float32Array(V);
    this.kc = Array.from({ length: L }, () => new Float32Array(T * D));
    this.vc = Array.from({ length: L }, () => new Float32Array(T * D));
  }

  forward(token, pos) {
    const { dim: D, ffn: F, layers: L, heads: H, vocab: V, eps } = this.cfg;
    const { p, slots, x, h, q, att, tmp, a, b, scores } = this;
    const hd = D / H;
    const scale = 1 / Math.sqrt(hd);
    const e = slots.emb[0];
    for (let i = 0; i < D; i++) x[i] = p[e + token * D + i];

    for (let l = 0; l < L; l++) {
      const s = (n) => slots[`l${l}.${n}`][0];
      rmsnorm(x, 0, p, s('rms1'), D, eps, h, 0);
      matvec(p, s('wq'), D, D, h, 0, q, 0);
      matvec(p, s('wk'), D, D, h, 0, this.kc[l], pos * D);
      matvec(p, s('wv'), D, D, h, 0, this.vc[l], pos * D);
      applyRope(q, 0, pos, this.rope, H);
      applyRope(this.kc[l], pos * D, pos, this.rope, H);

      const K = this.kc[l], Vc = this.vc[l];
      for (let hh = 0; hh < H; hh++) {
        const ho = hh * hd;
        let max = -Infinity;
        for (let t = 0; t <= pos; t++) {
          let d = 0;
          for (let i = 0; i < hd; i++) d += q[ho + i] * K[t * D + ho + i];
          d *= scale;
          scores[t] = d;
          if (d > max) max = d;
        }
        let sum = 0;
        for (let t = 0; t <= pos; t++) { scores[t] = exp(scores[t] - max); sum += scores[t]; }
        for (let t = 0; t <= pos; t++) scores[t] /= sum;
        for (let i = 0; i < hd; i++) {
          let acc = 0;
          for (let t = 0; t <= pos; t++) acc += scores[t] * Vc[t * D + ho + i];
          att[ho + i] = acc;
        }
      }
      matvec(p, s('wo'), D, D, att, 0, tmp, 0);
      for (let i = 0; i < D; i++) x[i] += tmp[i];

      rmsnorm(x, 0, p, s('rms2'), D, eps, h, 0);
      matvec(p, s('w1'), F, D, h, 0, a, 0);
      matvec(p, s('w3'), F, D, h, 0, b, 0);
      for (let i = 0; i < F; i++) a[i] = (a[i] / (1 + exp(-a[i]))) * b[i];
      matvec(p, s('w2'), D, F, a, 0, tmp, 0);
      for (let i = 0; i < D; i++) x[i] += tmp[i];
    }
    rmsnorm(x, 0, p, slots.rmsf[0], D, eps, h, 0);
    matvec(p, e, V, D, h, 0, this.logits, 0);
    return this.logits;
  }
}

// Pick the next token. Sorting breaks ties on the token id, and the
// random draw comes from mulberry32, so a (prompt, seed, settings)
// triple always yields the same text.
export function sample(logits, rng, { temperature, topP, repPenalty, seen }) {
  const V = logits.length;
  const z = new Float64Array(V);
  for (let i = 0; i < V; i++) {
    let v = logits[i];
    if (repPenalty !== 1 && seen.has(i)) v = v > 0 ? v / repPenalty : v * repPenalty;
    z[i] = v;
  }
  if (temperature <= 0) {
    let best = 0;
    for (let i = 1; i < V; i++) if (z[i] > z[best]) best = i;
    return best;
  }
  let max = -Infinity;
  for (let i = 0; i < V; i++) { z[i] /= temperature; if (z[i] > max) max = z[i]; }
  let sum = 0;
  for (let i = 0; i < V; i++) { z[i] = exp(z[i] - max); sum += z[i]; }
  const order = Array.from({ length: V }, (_, i) => i);
  order.sort((i, j) => (z[j] - z[i]) || (i - j));
  let mass = 0;
  let n = 0;
  while (n < V) { mass += z[order[n]] / sum; n++; if (mass >= topP) break; }
  let r = rng() * mass;
  for (let k = 0; k < n; k++) {
    r -= z[order[k]] / sum;
    if (r <= 0) return order[k];
  }
  return order[n - 1];
}

export const DEFAULT_SAMPLING = { temperature: 0.7, topP: 0.9, repPenalty: 1.1, maxTokens: 96, seed: 42 };

// Token-by-token generation. The sync generate() and the browser worker
// both drive this, so there is exactly one sampling path.
// opts.stop (optional): a string that ends the answer once the decoded
// output contains it. It needs the tokenizer, and it is part of the receipt
// settings, so a replay stops at exactly the same token.
export class Generator {
  constructor(model, promptIds, opts = {}, tokenizer = null) {
    this.o = { ...DEFAULT_SAMPLING, ...opts };
    this.model = model;
    this.tok = this.o.stop ? tokenizer : null;
    if (this.o.stop && !tokenizer) throw new Error('a stop string needs the tokenizer');
    this.stopped = false;
    const ctx = model.cfg.ctx;
    const keep = Math.max(1, ctx - this.o.maxTokens);
    this.ids = promptIds.length ? promptIds.slice(-keep) : [10];
    this.rng = mulberry32(this.o.seed);
    this.seen = new Set(this.ids);
    this.out = [];
    for (let i = 0; i < this.ids.length; i++) this.logits = model.forward(this.ids[i], i);
  }

  get done() {
    return this.stopped || this.out.length >= this.o.maxTokens || this.ids.length + this.out.length >= this.model.cfg.ctx;
  }

  next() {
    const next = sample(this.logits, this.rng, { ...this.o, seen: this.seen });
    this.out.push(next);
    this.seen.add(next);
    if (this.tok && this.tok.decode(this.out).includes(this.o.stop)) this.stopped = true;
    if (!this.done) this.logits = this.model.forward(next, this.ids.length + this.out.length - 1);
    return next;
  }
}

export function generate(model, promptIds, opts = {}, tokenizer = null) {
  const g = new Generator(model, promptIds, opts, tokenizer);
  while (!g.done) g.next();
  return g.out;
}
