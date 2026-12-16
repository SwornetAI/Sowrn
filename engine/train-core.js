// Forward and backward pass over a whole sequence, for training.
// Same arithmetic contract as inference: exact ops only, fixed order, so
// a training step can be re-executed by anyone and must hash the same.

import { exp, ln } from './math.js';
import { layout, ropeTables, dot } from './model.js';

function rmsFwd(X, t, p, wOff, D, eps, Y) {
  const o = t * D;
  let ss = 0;
  for (let i = 0; i < D; i++) ss += X[o + i] * X[o + i];
  const inv = 1 / Math.sqrt(ss / D + eps);
  for (let i = 0; i < D; i++) Y[o + i] = X[o + i] * inv * p[wOff + i];
  return inv;
}

function rmsBack(X, t, inv, p, wOff, D, dY, dX, g) {
  const o = t * D;
  let dot = 0;
  for (let i = 0; i < D; i++) dot += p[wOff + i] * dY[o + i] * X[o + i];
  const c = (inv * inv * inv * dot) / D;
  for (let i = 0; i < D; i++) {
    dX[o + i] += inv * p[wOff + i] * dY[o + i] - X[o + i] * c;
    g[wOff + i] += dY[o + i] * X[o + i] * inv;
  }
}

// Y[t] = W X[t] for all t. W is rows x cols.
function mmFwd(p, wOff, rows, cols, X, Y, T) {
  for (let t = 0; t < T; t++) {
    const xo = t * cols, yo = t * rows;
    for (let i = 0; i < rows; i++) Y[yo + i] = dot(p, wOff + i * cols, X, xo, cols);
  }
}

function transpose(src, so, rows, cols, dst) {
  for (let i = 0; i < rows; i++) {
    const r = so + i * cols;
    for (let j = 0; j < cols; j++) dst[j * rows + i] = src[r + j];
  }
}

// dX += W^T dY ; dW += dY^T X. Everything is turned into contiguous dot
// products over transposed copies, which is much faster in JS.
function mmBack(p, wOff, rows, cols, X, dY, dX, g, T, sc) {
  const { wt, yt, xt } = sc;
  transpose(p, wOff, rows, cols, wt);
  for (let t = 0; t < T; t++) {
    const xo = t * cols, yo = t * rows;
    for (let j = 0; j < cols; j++) dX[xo + j] += dot(wt, j * rows, dY, yo, rows);
  }
  transpose(dY, 0, T, rows, yt);
  transpose(X, 0, T, cols, xt);
  for (let i = 0; i < rows; i++) {
    const r = wOff + i * cols;
    for (let j = 0; j < cols; j++) g[r + j] += dot(yt, i * T, xt, j * T, T);
  }
}

function rope(V, T, D, H, tab, inverse) {
  const { half, hd } = tab;
  for (let t = 0; t < T; t++) {
    for (let h = 0; h < H; h++) {
      const base = t * D + h * hd;
      for (let i = 0; i < half; i++) {
        const c = tab.cos[t * half + i];
        const s = inverse ? -tab.sin[t * half + i] : tab.sin[t * half + i];
        const a = V[base + 2 * i], b = V[base + 2 * i + 1];
        V[base + 2 * i] = a * c - b * s;
        V[base + 2 * i + 1] = a * s + b * c;
      }
    }
  }
}

export class Trainer {
  constructor(cfg, T = cfg.ctx) {
    this.cfg = cfg;
    this.T = T;
    this.slots = layout(cfg).slots;
    this.rope = ropeTables(cfg);
    const { dim: D, ffn: F, layers: L, heads: H, vocab: V } = cfg;
    const f = (n) => new Float32Array(n);
    this.layers = Array.from({ length: L }, () => ({
      xin: f(T * D), h1: f(T * D), inv1: new Float64Array(T),
      q: f(T * D), k: f(T * D), v: f(T * D), P: f(H * T * T), ao: f(T * D),
      x2: f(T * D), h2: f(T * D), inv2: new Float64Array(T),
      A: f(T * F), B: f(T * F), G: f(T * F),
    }));
    this.xL = f(T * D); this.hf = f(T * D); this.invf = new Float64Array(T);
    this.logits = f(T * V);
    // backward scratch
    this.dx = f(T * D); this.dh = f(T * D); this.d2 = f(T * D); this.dao = f(T * D);
    this.dq = f(T * D); this.dk = f(T * D); this.dv = f(T * D);
    this.dG = f(T * F); this.dA = f(T * F); this.dB = f(T * F);
    this.dP = new Float64Array(T);
    this.mm = { wt: f(Math.max(V, F) * D), yt: f(T * Math.max(V, F, D)), xt: f(T * Math.max(D, F)) };
  }

  // tokens: length T + 1. Adds scale * d(loss_sum)/dp into g.
  // Returns the summed loss (nats) over T predictions.
  lossAndGrad(p, tokens, g, scale) {
    const { dim: D, ffn: F, layers: L, heads: H, vocab: V, eps } = this.cfg;
    const T = this.T;
    const S = this.slots;
    const hd = D / H;
    const sc = 1 / Math.sqrt(hd);
    const e = S.emb[0];

    // ---- forward ----
    let x = this.layers[0].xin;
    for (let t = 0; t < T; t++) {
      const tok = tokens[t];
      for (let i = 0; i < D; i++) x[t * D + i] = p[e + tok * D + i];
    }
    for (let l = 0; l < L; l++) {
      const c = this.layers[l];
      const s = (n) => S[`l${l}.${n}`][0];
      if (l > 0) c.xin.set(x);
      for (let t = 0; t < T; t++) c.inv1[t] = rmsFwd(c.xin, t, p, s('rms1'), D, eps, c.h1);
      mmFwd(p, s('wq'), D, D, c.h1, c.q, T);
      mmFwd(p, s('wk'), D, D, c.h1, c.k, T);
      mmFwd(p, s('wv'), D, D, c.h1, c.v, T);
      rope(c.q, T, D, H, this.rope, false);
      rope(c.k, T, D, H, this.rope, false);
      for (let h = 0; h < H; h++) {
        const ho = h * hd;
        for (let t = 0; t < T; t++) {
          const po = (h * T + t) * T;
          let max = -Infinity;
          for (let u = 0; u <= t; u++) {
            let d = 0;
            for (let i = 0; i < hd; i++) d += c.q[t * D + ho + i] * c.k[u * D + ho + i];
            d *= sc;
            c.P[po + u] = d;
            if (d > max) max = d;
          }
          let sum = 0;
          for (let u = 0; u <= t; u++) { const v = exp(c.P[po + u] - max); c.P[po + u] = v; sum += v; }
          for (let u = 0; u <= t; u++) c.P[po + u] /= sum;
          for (let i = 0; i < hd; i++) {
            let acc = 0;
            for (let u = 0; u <= t; u++) acc += c.P[po + u] * c.v[u * D + ho + i];
            c.ao[t * D + ho + i] = acc;
          }
        }
      }
      mmFwd(p, s('wo'), D, D, c.ao, c.x2, T);
      for (let i = 0; i < T * D; i++) c.x2[i] += c.xin[i];
      for (let t = 0; t < T; t++) c.inv2[t] = rmsFwd(c.x2, t, p, s('rms2'), D, eps, c.h2);
      mmFwd(p, s('w1'), F, D, c.h2, c.A, T);
      mmFwd(p, s('w3'), F, D, c.h2, c.B, T);
      for (let i = 0; i < T * F; i++) c.G[i] = (c.A[i] / (1 + exp(-c.A[i]))) * c.B[i];
      const out = l + 1 < L ? this.layers[l + 1].xin : this.xL;
      mmFwd(p, s('w2'), D, F, c.G, out, T);
      for (let i = 0; i < T * D; i++) out[i] += c.x2[i];
      x = out;
    }
    for (let t = 0; t < T; t++) this.invf[t] = rmsFwd(this.xL, t, p, S.rmsf[0], D, eps, this.hf);
    mmFwd(p, e, V, D, this.hf, this.logits, T);

    // ---- loss, and dlogits in place ----
    let loss = 0;
    const lg = this.logits;
    for (let t = 0; t < T; t++) {
      const o = t * V;
      let max = -Infinity;
      for (let v = 0; v < V; v++) if (lg[o + v] > max) max = lg[o + v];
      let sum = 0;
      for (let v = 0; v < V; v++) { const z = exp(lg[o + v] - max); lg[o + v] = z; sum += z; }
      const y = tokens[t + 1];
      loss += -ln(lg[o + y] / sum);
      for (let v = 0; v < V; v++) lg[o + v] = (lg[o + v] / sum) * scale;
      lg[o + y] -= scale;
    }

    // ---- backward ----
    const { dx, dh, d2, dao, dq, dk, dv, dG, dA, dB, dP, mm } = this;
    dh.fill(0);
    mmBack(p, e, V, D, this.hf, lg, dh, g, T, mm);
    dx.fill(0);
    for (let t = 0; t < T; t++) rmsBack(this.xL, t, this.invf[t], p, S.rmsf[0], D, dh, dx, g);

    for (let l = L - 1; l >= 0; l--) {
      const c = this.layers[l];
      const s = (n) => S[`l${l}.${n}`][0];
      // FFN: x_out = x2 + W2 G
      dG.fill(0);
      mmBack(p, s('w2'), D, F, c.G, dx, dG, g, T, mm);
      for (let i = 0; i < T * F; i++) {
        const a = c.A[i];
        const sg = 1 / (1 + exp(-a));
        dB[i] = dG[i] * a * sg;
        dA[i] = dG[i] * c.B[i] * sg * (1 + a * (1 - sg));
      }
      dh.fill(0);
      mmBack(p, s('w1'), F, D, c.h2, dA, dh, g, T, mm);
      mmBack(p, s('w3'), F, D, c.h2, dB, dh, g, T, mm);
      d2.set(dx);
      for (let t = 0; t < T; t++) rmsBack(c.x2, t, c.inv2[t], p, s('rms2'), D, dh, d2, g);

      // Attention: x2 = xin + Wo ao
      dao.fill(0);
      mmBack(p, s('wo'), D, D, c.ao, d2, dao, g, T, mm);
      dq.fill(0); dk.fill(0); dv.fill(0);
      for (let h = 0; h < H; h++) {
        const ho = h * hd;
        for (let t = 0; t < T; t++) {
          const po = (h * T + t) * T;
          let dsum = 0;
          for (let u = 0; u <= t; u++) {
            let d = 0;
            for (let i = 0; i < hd; i++) d += dao[t * D + ho + i] * c.v[u * D + ho + i];
            dP[u] = d;
            dsum += c.P[po + u] * d;
            const pu = c.P[po + u];
            for (let i = 0; i < hd; i++) dv[u * D + ho + i] += pu * dao[t * D + ho + i];
          }
          for (let u = 0; u <= t; u++) {
            const ds = c.P[po + u] * (dP[u] - dsum) * sc;
            if (ds === 0) continue;
            for (let i = 0; i < hd; i++) {
              dq[t * D + ho + i] += ds * c.k[u * D + ho + i];
              dk[u * D + ho + i] += ds * c.q[t * D + ho + i];
            }
          }
        }
      }
      rope(dq, T, D, H, this.rope, true);
      rope(dk, T, D, H, this.rope, true);
      dh.fill(0);
      mmBack(p, s('wq'), D, D, c.h1, dq, dh, g, T, mm);
      mmBack(p, s('wk'), D, D, c.h1, dk, dh, g, T, mm);
      mmBack(p, s('wv'), D, D, c.h1, dv, dh, g, T, mm);
      dx.set(d2);
      for (let t = 0; t < T; t++) rmsBack(c.xin, t, c.inv1[t], p, s('rms1'), D, dh, dx, g);
    }
    for (let t = 0; t < T; t++) {
      const tok = tokens[t];
      for (let i = 0; i < D; i++) g[e + tok * D + i] += dx[t * D + i];
    }
    return loss;
  }
}

// AdamW with a fixed evaluation order. Bias correction tracks beta^t by
// repeated multiplication instead of Math.pow.
export class AdamW {
  constructor(n, { lr = 3e-3, beta1 = 0.9, beta2 = 0.95, eps = 1e-8, wd = 0.1 } = {}) {
    this.m = new Float64Array(n);
    this.v = new Float64Array(n);
    this.b1 = beta1; this.b2 = beta2; this.eps = eps; this.wd = wd; this.lr = lr;
    this.b1t = 1; this.b2t = 1; this.t = 0;
  }

  // decayMask[i] = 1 where weight decay applies (matrices), 0 for norms.
  step(p, g, lr, decayMask, clip = 1) {
    this.t++;
    this.b1t *= this.b1; this.b2t *= this.b2;
    let ss = 0;
    for (let i = 0; i < g.length; i++) ss += g[i] * g[i];
    const norm = Math.sqrt(ss);
    const k = norm > clip ? clip / norm : 1;
    const c1 = 1 - this.b1t, c2 = 1 - this.b2t;
    const { m, v, b1, b2, eps, wd } = this;
    for (let i = 0; i < p.length; i++) {
      const gi = g[i] * k;
      m[i] = b1 * m[i] + (1 - b1) * gi;
      v[i] = b2 * v[i] + (1 - b2) * gi * gi;
      const upd = (m[i] / c1) / (Math.sqrt(v[i] / c2) + eps);
      p[i] = p[i] - lr * (upd + (decayMask[i] ? wd * p[i] : 0));
    }
    return norm;
  }
}

export function decayMask(cfg) {
  const { slots, total } = layout(cfg);
  const mask = new Uint8Array(total);
  for (const [name, [off, size]] of Object.entries(slots)) {
    if (!(name.endsWith('rms1') || name.endsWith('rms2') || name === 'rmsf')) mask.fill(1, off, off + size);
  }
  return mask;
}
