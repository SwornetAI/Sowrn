// Model file format "seed-weights/1".
//
// Slots are written in layout order. Norm vectors are float32. Every
// matrix row gets a float32 scale and int8 values: w = q * scale.
// Dequantized weights are stored in a Float32Array, so loading is exact
// and every runner sees the same numbers.

import { layout } from './model.js';

const isNorm = (name) => name.endsWith('rms1') || name.endsWith('rms2') || name === 'rmsf';

function rowsCols(cfg, name, size) {
  if (name === 'emb') return [cfg.vocab, cfg.dim];
  if (/\.w[qkvo]$/.test(name)) return [cfg.dim, cfg.dim];
  if (/\.w[13]$/.test(name)) return [cfg.ffn, cfg.dim];
  if (/\.w2$/.test(name)) return [cfg.dim, cfg.ffn];
  return [1, size];
}

export function quantize(cfg, params) {
  const { slots } = layout(cfg);
  const parts = [];
  let bytes = 0;
  for (const [name, [off, size]] of Object.entries(slots)) {
    if (isNorm(name)) {
      const f = new Float32Array(params.subarray(off, off + size));
      parts.push(new Uint8Array(f.buffer));
      bytes += f.byteLength;
      continue;
    }
    const [rows, cols] = rowsCols(cfg, name, size);
    const scales = new Float32Array(rows);
    const q = new Int8Array(rows * cols);
    for (let r = 0; r < rows; r++) {
      let max = 0;
      for (let c = 0; c < cols; c++) max = Math.max(max, Math.abs(params[off + r * cols + c]));
      const s = max > 0 ? max / 127 : 1;
      scales[r] = s;
      const fs = scales[r];
      for (let c = 0; c < cols; c++) q[r * cols + c] = Math.max(-127, Math.min(127, Math.round(params[off + r * cols + c] / fs)));
    }
    parts.push(new Uint8Array(scales.buffer), new Uint8Array(q.buffer));
    bytes += scales.byteLength + q.byteLength;
  }
  const out = new Uint8Array(bytes);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function dequantize(cfg, bytes) {
  const { slots, total } = layout(cfg);
  const p = new Float32Array(total);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let o = 0;
  for (const [name, [off, size]] of Object.entries(slots)) {
    if (isNorm(name)) {
      for (let i = 0; i < size; i++) { p[off + i] = dv.getFloat32(o, true); o += 4; }
      continue;
    }
    const [rows, cols] = rowsCols(cfg, name, size);
    const scales = new Float32Array(rows);
    for (let r = 0; r < rows; r++) { scales[r] = dv.getFloat32(o, true); o += 4; }
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) { p[off + r * cols + c] = dv.getInt8(o) * scales[r]; o++; }
    }
  }
  if (o !== bytes.length) throw new Error(`weights size mismatch: read ${o} of ${bytes.length}`);
  return p;
}

export const CHUNK = 65536;

export function chunk(bytes, size = CHUNK) {
  const out = [];
  for (let o = 0; o < bytes.length; o += size) out.push(bytes.subarray(o, Math.min(bytes.length, o + size)));
  return out;
}

// Stable JSON: sorted keys, no whitespace. Used for every hash we commit.
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}
