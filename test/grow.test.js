// Grow end to end on a small synthetic checkpoint: honest browsers produce
// exactly the weights one machine would, and a cheater is caught.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Grow } from '../tools/grow.js';
import { computeGradient } from '../engine/grow-compute.js';
import { AdamW, decayMask } from '../engine/train-core.js';
import { DEFAULT_CONFIG, initParams } from '../engine/model.js';
import { sha256Typed } from '../engine/sha256.js';

const CFG = { ...DEFAULT_CONFIG, vocab: 64, dim: 16, layers: 1, heads: 2, ffn: 32, ctx: 16 };
const meta = { step: 5, t: 5, b1t: 0.9 ** 5, b2t: 0.999 ** 5, cfg: CFG, source: 'test' };

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), 'seed-grow-'));
  const ckpt = join(root, 'data/ckpt');
  await mkdir(ckpt, { recursive: true });
  const tokens = new Uint16Array(4000).map((_, i) => (i * 7 + (i >> 3)) % CFG.vocab);
  await writeFile(join(root, 'data/tokens.bin'), new Uint8Array(tokens.buffer));
  const params = initParams(CFG, 7);
  const N = params.length;
  const f = new Float64Array(3 * N);
  for (let i = 0; i < N; i++) { f[i] = params[i]; f[N + i] = 1e-4 * Math.sin(i); f[2 * N + i] = 1e-6; }
  await writeFile(join(ckpt, `step-${meta.step}.bin`), new Uint8Array(f.buffer));
  await writeFile(join(ckpt, 'latest.json'), JSON.stringify({ ...meta, paramsSha256: sha256Typed(params) }));
  return root;
}
const session = () => randomBytes(16).toString('hex');

async function work(grow, s, { lie = false } = {}) {
  const job = grow.job(s);
  if (!job.role) return job;
  const params = new Float32Array(grow.paramsBytes.buffer.slice(grow.paramsBytes.byteOffset, grow.paramsBytes.byteOffset + grow.paramsBytes.length));
  const r = computeGradient(job.cfg, params, job.tokens, job.scale);
  const sha256 = lie ? 'f'.repeat(64) : r.sha256;
  const body = job.role === 'primary' ? Buffer.from(r.grad.buffer) : null;
  return { job, res: await grow.submit(s, { step: job.step, slot: job.slot, sha256, loss: r.loss }, body) };
}
const until = async (f, ms = 60000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 50)); } };

test('Grow: two honest contributors give the single-machine result', { timeout: 180000 }, async () => {
  const root = await sandbox();
  const grow = new Grow({ root, batch: 2, spotRate: 0, ckptEvery: 1, keepCkpts: 1, evalEvery: 1e9 });
  await grow.ready;
  const buf = await readFile(join(root, `data/ckpt/step-${meta.step}.bin`));
  const start = grow.step;
  const before = new Float32Array(grow.params);
  const offsets = grow.round.offsets;
  const A = session(), B = session();
  assert.equal((await work(grow, A)).job.role, 'primary');
  assert.equal((await work(grow, A)).job.role, 'primary');
  assert.equal(grow.job(A).wait, true, 'A cannot verify its own slots');
  assert.equal((await work(grow, B)).res.status, 'accepted');
  assert.equal((await work(grow, B)).res.status, 'accepted');
  await until(() => grow.step === start + 1 && !grow.applying);

  // Reference: same sequences, summed in slot order, one AdamW step.
  const cfg = grow.cfg;
  const N = before.length;
  const f = new Float64Array(buf.buffer, buf.byteOffset, buf.byteLength / 8);
  const opt = new AdamW(N, { lr: grow.lr });
  opt.m.set(f.subarray(N, 2 * N)); opt.v.set(f.subarray(2 * N, 3 * N));
  Object.assign(opt, { t: meta.t, b1t: meta.b1t, b2t: meta.b2t });
  const g = new Float32Array(N);
  for (const o of offsets) {
    const { grad } = computeGradient(cfg, before, grow.tokens.subarray(o, o + cfg.ctx + 1), 1 / (2 * cfg.ctx));
    for (let i = 0; i < N; i++) g[i] += grad[i];
  }
  opt.step(before, g, grow.lr, decayMask(cfg), 1);
  assert.equal(sha256Typed(grow.params), sha256Typed(before));
  const saved = JSON.parse(await readFile(join(root, 'data/ckpt/latest.json'), 'utf8'));
  assert.equal(saved.step, start + 1);
  assert.equal(saved.paramsSha256, sha256Typed(before));
  // keepCkpts: 1 prunes the starting checkpoint once the next one is written.
  assert.equal(existsSync(join(root, `data/ckpt/step-${start}.bin`)), false);
  assert.equal(existsSync(join(root, `data/ckpt/step-${start + 1}.bin`)), true);
  assert.equal(grow.state(A).you.points, 2);
  await grow.close();
  await rm(root, { recursive: true, force: true });
});

test('Grow: a lying verifier is caught and banned, the slot still lands', { timeout: 180000 }, async () => {
  const root = await sandbox();
  const grow = new Grow({ root, batch: 1, spotRate: 0, ckptEvery: 1e9, evalEvery: 1e9 });
  await grow.ready;
  const start = grow.step;
  const A = session(), C = session(), B = session();
  await work(grow, A);
  assert.equal((await work(grow, C, { lie: true })).res.status, 'checking');
  await until(() => !grow.round.slots[0].checking);
  assert.equal(grow.state(C).you.banned, true);
  assert.equal(grow.job(C).code, 403);
  assert.equal((await work(grow, B)).res.status, 'accepted');
  await until(() => grow.step === start + 1);
  await grow.close();
  await rm(root, { recursive: true, force: true });
});
