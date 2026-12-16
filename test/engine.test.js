import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { exp, sin, cos, ln } from '../engine/math.js';
import { sha256 } from '../engine/sha256.js';
import { Tokenizer, trainMerges } from '../engine/tokenizer.js';
import { initParams, layout, Model, generate } from '../engine/model.js';
import { Trainer } from '../engine/train-core.js';
import { sha256Typed } from '../engine/sha256.js';

const TINY = { vocab: 300, dim: 16, layers: 2, heads: 2, ffn: 24, ctx: 12, ropeTheta: 10000, eps: 1e-5 };

test('deterministic math is accurate', () => {
  for (const x of [-20, -3.3, -1, -0.1, 0, 0.5, 1, 2.7, 10, 50]) {
    assert.ok(Math.abs(exp(x) - Math.exp(x)) / Math.exp(x) < 1e-13, `exp(${x})`);
  }
  for (const x of [-100, -3, -0.5, 0, 0.7, 2, 6, 40, 255]) {
    assert.ok(Math.abs(sin(x) - Math.sin(x)) < 1e-12, `sin(${x})`);
    assert.ok(Math.abs(cos(x) - Math.cos(x)) < 1e-12, `cos(${x})`);
  }
  for (const x of [1e-6, 0.3, 1, 7, 1e4]) assert.ok(Math.abs(ln(x) - Math.log(x)) < 1e-12, `ln(${x})`);
});

test('sha256 matches node crypto', () => {
  for (const s of ['', 'abc', 'x'.repeat(1000), 'Privacy is necessary for an open society']) {
    assert.equal(sha256(s), createHash('sha256').update(s).digest('hex'));
  }
});

test('tokenizer round-trips text', () => {
  const text = 'the cat sat on the mat. the cat ran. Ünïcode ok, 12345 done.\n\n  spaced   out';
  const tok = new Tokenizer(trainMerges(text.repeat(5), 40));
  assert.equal(tok.decode(tok.encode(text)), text);
});

test('gradients match finite differences', () => {
  const cfg = { ...TINY };
  const p = initParams(cfg, 7);
  for (let i = 0; i < p.length; i++) if (p[i] !== 1) p[i] *= 15; // larger matrices, clearer signal
  const tokens = Int32Array.from({ length: cfg.ctx + 1 }, (_, i) => (i * 37 + 5) % cfg.vocab);
  const tr = new Trainer(cfg);
  const g = new Float32Array(p.length);
  tr.lossAndGrad(p, tokens, g, 1);

  const { slots } = layout(cfg);
  const lossAt = () => tr.lossAndGrad(p, tokens, new Float32Array(p.length), 1);
  let checked = 0, worst = 0;
  for (const name of Object.keys(slots)) {
    const [off, size] = slots[name];
    for (const k of [0, Math.floor(size / 2), size - 1]) {
      const i = off + k;
      const orig = p[i];
      const h = 1e-2;
      p[i] = orig + h; const lp = lossAt();
      p[i] = orig - h; const lm = lossAt();
      p[i] = orig;
      const num = (lp - lm) / (2 * h);
      const err = Math.abs(num - g[i]) / Math.max(1e-3, Math.abs(num) + Math.abs(g[i]));
      worst = Math.max(worst, err);
      checked++;
    }
  }
  assert.ok(worst < 0.05, `worst relative gradient error ${worst} over ${checked} params`);
});

test('generation is bit-identical across runs', () => {
  const cfg = { ...TINY };
  const p = initParams(cfg, 3);
  const opts = { temperature: 0.7, topP: 0.9, repPenalty: 1.1, maxTokens: 8, seed: 42 };
  const a = generate(new Model(cfg, p), [1, 2, 3], opts);
  const b = generate(new Model(cfg, p), [1, 2, 3], opts);
  assert.deepEqual(a, b);
  const c = generate(new Model(cfg, p), [1, 2, 3], { ...opts, seed: 43 });
  assert.equal(a.length, 8);
  assert.ok(c.length === 8);
});

test('a training step is reproducible', () => {
  const cfg = { ...TINY };
  const tokens = Int32Array.from({ length: cfg.ctx + 1 }, (_, i) => (i * 11 + 2) % cfg.vocab);
  const run = () => {
    const p = initParams(cfg, 1);
    const g = new Float32Array(p.length);
    new Trainer(cfg).lossAndGrad(p, tokens, g, 1 / cfg.ctx);
    return sha256Typed(g);
  };
  assert.equal(run(), run());
});
