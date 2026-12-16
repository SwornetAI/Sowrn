// Train Seed v0.1 on the canon with every CPU core, deterministically.
//
// Determinism rules (the training contract):
//  - each sequence's gradient is computed alone into its own slot;
//  - slots are summed in slot order, then AdamW updates in index order;
//  - batch offsets come from batchOffsets(step), a pure function.
// So step N always produces the same weights, on any machine, with any
// number of threads. Checkpoints record the weight hash at each step.
//
// Env: STEPS, BATCH, WORKERS, RESUME=1, EVAL_EVERY, CKPT_EVERY.

import { Worker } from 'node:worker_threads';
import { readFile, writeFile, mkdir, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { cpus } from 'node:os';
import { DEFAULT_CONFIG, initParams } from '../engine/model.js';
import { AdamW, decayMask } from '../engine/train-core.js';
import { cos } from '../engine/math.js';
import { mulberry32 } from '../engine/rng.js';
import { sha256Typed } from '../engine/sha256.js';

const cfg = { ...DEFAULT_CONFIG };
const T = cfg.ctx;
const STEPS = Number(process.env.STEPS || 1000);
const BATCH = Number(process.env.BATCH || 36);
const WORKERS = Number(process.env.WORKERS || Math.max(1, cpus().length - 2));
const EVAL_EVERY = Number(process.env.EVAL_EVERY || 50);
const CKPT_EVERY = Number(process.env.CKPT_EVERY || 50);
const LR_MAX = 3e-3, LR_MIN = 3e-4, WARMUP = 50;
const SEED = 42;
const CKPT = 'data/ckpt';
const LOG = 'data/train-log.jsonl';

export function lrAt(step) {
  if (step < WARMUP) return (LR_MAX * (step + 1)) / WARMUP;
  const p = (step - WARMUP) / Math.max(1, STEPS - WARMUP);
  return LR_MIN + 0.5 * (LR_MAX - LR_MIN) * (1 + cos(Math.PI * Math.min(1, p)));
}

export function batchOffsets(step, n, max) {
  const rng = mulberry32((SEED ^ Math.imul(step + 1, 0x9e3779b1)) >>> 0);
  return Array.from({ length: n }, () => Math.floor(rng() * max));
}

async function main() {
  const raw = await readFile('data/tokens.bin');
  const all = new Uint16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
  const tokensSab = new SharedArrayBuffer(all.byteLength);
  new Uint16Array(tokensSab).set(all);
  const valStart = Math.floor(all.length * 0.98);
  const trainMax = valStart - T - 1;
  const valOffsets = Array.from({ length: 16 }, (_, i) => valStart + Math.floor((i * (all.length - valStart - T - 1)) / 16));

  const init = initParams(cfg, SEED);
  const N = init.length;
  const paramsSab = new SharedArrayBuffer(N * 4);
  const params = new Float32Array(paramsSab);
  params.set(init);
  const opt = new AdamW(N, { lr: LR_MAX });
  const mask = decayMask(cfg);
  let start = 0;

  await mkdir(CKPT, { recursive: true });
  if (process.env.RESUME && existsSync(`${CKPT}/latest.json`)) {
    const meta = JSON.parse(await readFile(`${CKPT}/latest.json`, 'utf8'));
    const buf = await readFile(`${CKPT}/step-${meta.step}.bin`);
    const f = new Float64Array(buf.buffer, buf.byteOffset, buf.byteLength / 8);
    for (let i = 0; i < N; i++) params[i] = f[i];
    opt.m.set(f.subarray(N, 2 * N));
    opt.v.set(f.subarray(2 * N, 3 * N));
    opt.t = meta.t; opt.b1t = meta.b1t; opt.b2t = meta.b2t;
    start = meta.step;
    if (sha256Typed(params) !== meta.paramsSha256) throw new Error('checkpoint hash mismatch');
    console.log(`resumed at step ${start}`);
  }

  const slotSabs = Array.from({ length: BATCH }, () => new SharedArrayBuffer(N * 4));
  const slots = slotSabs.map((s) => new Float32Array(s));
  const workers = Array.from({ length: WORKERS }, () => new Worker(new URL('./worker.js', import.meta.url), {
    workerData: { cfg, T, paramsSab, tokensSab, slotSabs },
  }));
  let reqId = 0;
  const call = (w, msg) => new Promise((resolve) => {
    const id = ++reqId;
    const on = (m) => { if (m.id === id) { w.off('message', on); resolve(m.losses); } };
    w.on('message', on);
    w.postMessage({ ...msg, id });
  });
  const runJobs = async (jobs, scale, gradless) => {
    const parts = workers.map(() => []);
    jobs.forEach((j, i) => parts[i % WORKERS].push(j));
    const res = await Promise.all(parts.map((p, i) => (p.length ? call(workers[i], { jobs: p, scale, gradless }) : [])));
    return res.flat().sort((a, b) => a.slot - b.slot);
  };

  const g = new Float32Array(N);
  const evalLoss = async () => {
    const res = await runJobs(valOffsets.map((offset, slot) => ({ slot, offset })), 0, true);
    return res.reduce((s, r) => s + r.loss, 0) / (valOffsets.length * T);
  };

  const saveCkpt = async (step) => {
    const f = new Float64Array(3 * N);
    for (let i = 0; i < N; i++) f[i] = params[i];
    f.set(opt.m, N); f.set(opt.v, 2 * N);
    await writeFile(`${CKPT}/step-${step}.bin`, new Uint8Array(f.buffer));
    await writeFile(`${CKPT}/params-${step}.bin`, new Uint8Array(params.buffer.slice(0)));
    const meta = { step, t: opt.t, b1t: opt.b1t, b2t: opt.b2t, paramsSha256: sha256Typed(params), cfg };
    await writeFile(`${CKPT}/latest.json`, JSON.stringify(meta, null, 2));
    return meta.paramsSha256;
  };

  console.log(`params ${N}, batch ${BATCH}x${T} tokens, ${WORKERS} workers, steps ${start}..${STEPS}`);
  if (start === 0) {
    const v = await evalLoss();
    console.log(`step 0 val ${v.toFixed(4)}`);
    await appendFile(LOG, JSON.stringify({ step: 0, val: v, paramsSha256: sha256Typed(params) }) + '\n');
  }
  const scale = 1 / (BATCH * T);
  let t0 = Date.now();
  for (let step = start; step < STEPS; step++) {
    const offsets = batchOffsets(step, BATCH, trainMax);
    const res = await runJobs(offsets.map((offset, slot) => ({ slot, offset })), scale, false);
    g.fill(0);
    for (let s = 0; s < BATCH; s++) {
      const gs = slots[s];
      for (let i = 0; i < N; i++) g[i] += gs[i];
    }
    const lr = lrAt(step);
    const norm = opt.step(params, g, lr, mask, 1);
    const loss = res.reduce((s, r) => s + r.loss, 0) / (BATCH * T);
    const done = step + 1;
    const dt = (Date.now() - t0) / 1000;
    t0 = Date.now();
    const rec = { step: done, loss, lr, gradNorm: norm, sec: dt };
    if (done % EVAL_EVERY === 0 || done === STEPS) rec.val = await evalLoss();
    if (done % CKPT_EVERY === 0 || done === STEPS) rec.paramsSha256 = await saveCkpt(done);
    await appendFile(LOG, JSON.stringify(rec) + '\n');
    const eta = ((STEPS - done) * dt) / 60;
    console.log(`step ${done}/${STEPS} loss ${loss.toFixed(4)}${rec.val ? ` val ${rec.val.toFixed(4)}` : ''} lr ${lr.toExponential(2)} gn ${norm.toFixed(2)} ${dt.toFixed(1)}s eta ${eta.toFixed(0)}m`);
  }
  await Promise.all(workers.map((w) => w.terminate()));
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}` || process.argv[1].endsWith('train.js')) main();
