// Compare engine/model.js logits with PyTorch's for the same params.
// Usage: node train/v2/parity.mjs DIR   (DIR holds params-parity.bin, parity.json)
import { readFileSync } from 'node:fs';
import { Model } from '../../engine/model.js';
const dir = process.argv[2];
const cfg = { vocab: 4096, dim: 320, layers: 7, heads: 5, ffn: 864, ctx: 512, ropeTheta: 10000, eps: 1e-5 };
const raw = readFileSync(`${dir}/params-parity.bin`);
const p = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
const ref = JSON.parse(readFileSync(`${dir}/parity.json`, 'utf8'));
const m = new Model(cfg, p);
let worst = 0;
for (let t = 0; t < ref.ids.length; t++) {
  const lg = m.forward(ref.ids[t], t);
  const k = ref.at.indexOf(t);
  if (k < 0) continue;
  for (let i = 0; i < 64; i++) worst = Math.max(worst, Math.abs(lg[i] - ref.logits[k][i]));
}
console.log(`params ${p.length}, worst |logit diff| ${worst.toExponential(2)}`, worst < 1e-3 ? 'PARITY OK' : 'PARITY FAIL');
