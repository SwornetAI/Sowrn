// Pack the v0.3 checkpoint (v0.2 fine-tuned on crypto data by train/v2/train.py
// --init) into a release: int8 weights in 64 KB chunks, the unchanged v0.2
// tokenizer and a manifest that hashes everything and records the data mix.
//
// Usage: node train/v3/pack.js [step]
//   reads data/v3/run/{latest.json,params-STEP.bin,train-log.jsonl}
//   writes dist/models/0.3.0/. dist/models/index.json changes only with
//   SET_LATEST=1, so the site keeps serving 0.2.0 until 0.3.0 is switched on.

import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { quantize, dequantize, chunk, canonical } from '../../engine/format.js';
import { sha256, sha256Typed } from '../../engine/sha256.js';

const VERSION = '0.3.0';
const OUT = `dist/models/${VERSION}`;
const RUN = 'data/v3/run';
const PARENT = JSON.parse(await readFile('dist/models/index.json', 'utf8')).models['0.2.0'];

const meta = JSON.parse(await readFile(`${RUN}/latest.json`, 'utf8'));
const step = Number(process.argv[2] || meta.step);
const cfg = meta.cfg;
const raw = await readFile(`${RUN}/params-${step}.bin`);
const params = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
if (meta.step === step && sha256Typed(params) !== meta.paramsSha256) {
  // sha256Typed hashes the float32 bytes, the same bytes train.py hashed.
  throw new Error('checkpoint does not match latest.json');
}

const weights = quantize(cfg, params);
const deq = dequantize(cfg, weights);
let err = 0;
for (let i = 0; i < params.length; i++) err = Math.max(err, Math.abs(params[i] - deq[i]));

const tokenizerJson = await readFile('data/v2/tokenizer.json', 'utf8');
const mix = JSON.parse(await readFile('data/v3/sources.json', 'utf8'));
const parentCkpt = JSON.parse(await readFile('data/v2/run/latest.json', 'utf8'));
const log = (await readFile(`${RUN}/train-log.jsonl`, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
const atStep = log.filter((r) => r.step <= step);
const last = [...atStep].reverse().find((r) => r.loss !== undefined);
const lastVal = [...atStep].reverse().find((r) => r.val !== undefined);
const crypto = lastVal?.['val_val-crypto'] ?? null;

await rm(OUT, { recursive: true, force: true });
await mkdir(`${OUT}/chunks`, { recursive: true });
const pieces = chunk(weights);
const chunks = [];
for (let i = 0; i < pieces.length; i++) {
  const name = `chunks/${String(i).padStart(3, '0')}.seed`;
  await writeFile(`${OUT}/${name}`, pieces[i]);
  chunks.push({ path: name, bytes: pieces[i].length, sha256: sha256(pieces[i]) });
}
await writeFile(`${OUT}/tokenizer.json`, tokenizerJson);

const manifest = {
  format: 'seed-manifest/1',
  name: 'Seed',
  version: VERSION,
  parent: PARENT.id, // v0.2 model id
  config: cfg,
  parameters: params.length,
  weights: { format: 'seed-weights/1', bytes: weights.length, sha256: sha256(weights), chunks },
  dequantizedSha256: sha256Typed(deq),
  tokenizer: { path: 'tokenizer.json', sha256: sha256(tokenizerJson) },
  sampling: { temperature: 0.7, topP: 0.9, repPenalty: 1.1, maxTokens: 96, seed: 42 },
  prompting: { question: 'Question: {text}\nAnswer:' },
  training: {
    contract: 'seed-train-gpu/1',
    replayable: false,
    note: 'v0.2 fine-tuned on crypto data on one GPU with PyTorch (bf16). Not bit-exact replayable; the data, code and checkpoint hashes are recorded instead.',
    code: 'train/v2/train.py',
    build: 'train/v3/build.py',
    initCheckpointSha256: parentCkpt.paramsSha256,
    steps: step,
    batch: 128,
    context: cfg.ctx,
    tokensSeen: step * 128 * cfg.ctx,
    finalCheckpointSha256: meta.step === step ? meta.paramsSha256 : null,
    trainLoss: last?.loss ?? null,
    valLoss: lastVal?.val ?? null,
    cryptoValLoss: crypto,
    tokensSha256: mix.tokensSha256,
    mix: mix.mix,
    sources: [
      { id: 'crypto-qa', sha256: mix.sources['crypto-qa'].sha256, licence: mix.sources['crypto-qa'].licence },
      { id: 'wikipedia', articles: mix.sources.wikipedia.articles.map((a) => ({ title: a.title, revid: a.revid })), licence: mix.sources.wikipedia.licence },
      { id: 'replay', parentTokensSha256: mix.parent.tokensSha256, licence: 'see the parent release (0.2.0) manifest' },
    ],
  },
};
const manifestJson = canonical(manifest);
const modelId = sha256(manifestJson);
await writeFile(`${OUT}/manifest.json`, manifestJson);
if (process.env.SET_LATEST === '1') {
  const index = JSON.parse(await readFile('dist/models/index.json', 'utf8'));
  index.latest = VERSION;
  index.models[VERSION] = { id: modelId, path: `models/${VERSION}/manifest.json` };
  await writeFile('dist/models/index.json', canonical(index));
  console.log('dist/models/index.json now points at', VERSION);
}

console.log(`packed step ${step}: ${params.length} params, ${weights.length} bytes in ${chunks.length} chunks`);
console.log(`max quantization error ${err.toExponential(2)}`);
console.log(`model id ${modelId}`);
