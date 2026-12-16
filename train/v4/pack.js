// Pack the v4 checkpoint (a new ~100M-parameter model: pretrained from random
// weights on FineWeb-Edu plus the v0.2 corpus, then tuned on the v0.3
// question/crypto mix) into a release: int8 weights in 64 KB chunks, the v4
// tokenizer and a manifest that hashes everything and records the data.
//
// Usage: VERSION=1.0.0 node train/v4/pack.js [step]
//   reads data/v4/run-sft/{latest.json,params-STEP.bin,train-log.jsonl},
//         data/v4/run-pre/{latest.json,train-log.jsonl}, data/v4/tokenizer.json,
//         data/v4/tokens.json, data/v4/fineweb.json, data/v4/sft/sources.json
//   writes dist/models/VERSION/. dist/models/index.json changes only with
//   SET_LATEST=1. RUN=run-sftA SFT=sftA picks another tuning run.

import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { quantize, dequantize, chunk, canonical } from '../../engine/format.js';
import { sha256, sha256Typed } from '../../engine/sha256.js';

const VERSION = process.env.VERSION || '1.0.0';
const OUT = `dist/models/${VERSION}`;
const V4 = 'data/v4';
const RUN = `${V4}/${process.env.RUN || 'run-sft'}`;
const SFT = `${V4}/${process.env.SFT || 'sft'}`;
const PRE = `${V4}/run-pre`;
const index = JSON.parse(await readFile('dist/models/index.json', 'utf8'));
const PARENT = index.models['0.3.0']; // previous release; v4 is trained from scratch, not from it

const readLog = async (dir) => (await readFile(`${dir}/train-log.jsonl`, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
const meta = JSON.parse(await readFile(`${RUN}/latest.json`, 'utf8'));
const pre = JSON.parse(await readFile(`${PRE}/latest.json`, 'utf8'));
const step = Number(process.argv[2] || meta.step);
const cfg = meta.cfg;
const raw = await readFile(`${RUN}/params-${step}.bin`);
const params = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
if (meta.step === step && sha256Typed(params) !== meta.paramsSha256) throw new Error('checkpoint does not match latest.json');

const weights = quantize(cfg, params);
const deq = dequantize(cfg, weights);
let err = 0;
for (let i = 0; i < params.length; i++) err = Math.max(err, Math.abs(params[i] - deq[i]));

const tokenizerJson = await readFile(`${V4}/tokenizer.json`, 'utf8');
const tokens = JSON.parse(await readFile(`${V4}/tokens.json`, 'utf8'));
const web = JSON.parse(await readFile(`${V4}/fineweb.json`, 'utf8'));
const v2 = JSON.parse(await readFile('data/v2/sources.json', 'utf8'));
const mix = JSON.parse(await readFile(`${SFT}/sources.json`, 'utf8'));
const inst = await readFile(`${V4}/instruct.json`, 'utf8').then(JSON.parse).catch(() => null);
const preLog = await readLog(PRE);
const sftLog = (await readLog(RUN)).filter((r) => r.step <= step);
const lastOf = (log, key) => [...log].reverse().find((r) => r[key] !== undefined)?.[key] ?? null;

await rm(OUT, { recursive: true, force: true });
await mkdir(`${OUT}/chunks`, { recursive: true });
const pieces = chunk(weights);
const chunks = [];
for (let i = 0; i < pieces.length; i++) {
  const name = `chunks/${String(i).padStart(4, '0')}.seed`;
  await writeFile(`${OUT}/${name}`, pieces[i]);
  chunks.push({ path: name, bytes: pieces[i].length, sha256: sha256(pieces[i]) });
}
await writeFile(`${OUT}/tokenizer.json`, tokenizerJson);

const manifest = {
  format: 'seed-manifest/1',
  name: 'Swornet',
  version: VERSION,
  parent: PARENT.id, // previous release (0.3.0); the weights start from random, not from it
  config: cfg,
  parameters: params.length,
  weights: { format: 'seed-weights/1', bytes: weights.length, sha256: sha256(weights), chunks },
  dequantizedSha256: sha256Typed(deq),
  tokenizer: { path: 'tokenizer.json', sha256: sha256(tokenizerJson) },
  sampling: { temperature: 0.7, topP: 0.9, repPenalty: 1.1, maxTokens: 160, seed: 42 },
  prompting: { question: 'Question: {text}\nAnswer:' },
  training: {
    contract: 'seed-train-gpu/1',
    replayable: false,
    note: 'Trained from random weights on one GPU with PyTorch (bf16), then tuned on question and crypto data. Not bit-exact replayable; the data, code and checkpoint hashes are recorded instead.',
    steps: pre.step + step, // pretraining plus tuning, for the model view
    valLoss: lastOf(sftLog, 'val'),
    licence: 'FineWeb-Edu (ODC-By 1.0); Project Gutenberg (public domain); TinyStories (CDLA-Sharing-1.0); Simple English Wikipedia and Wikipedia (CC BY-SA); OpenAssistant oasst1/oasst2 and SmolTalk (Apache-2.0); Dolly (CC BY-SA 3.0); Swornet Q&A (CC0)',
    code: 'train/v2/train.py',
    build: ['train/v4/fineweb.py', 'train/v4/bpe4.py', 'train/v3/build.py', 'train/v4/sft.sh'],
    pretrain: {
      steps: pre.step,
      tokensSeen: pre.step * 128 * 2 * cfg.ctx,
      checkpointSha256: pre.paramsSha256,
      tokensSha256: tokens.tokensSha256,
      valLoss: lastOf(preLog, 'val'),
      webValLoss: lastOf(preLog, 'val_val-web'),
    },
    tune: {
      steps: step,
      tokensSeen: step * 64 * cfg.ctx,
      finalCheckpointSha256: meta.step === step ? meta.paramsSha256 : null,
      tokensSha256: mix.tokensSha256,
      mix: mix.mix,
      valLoss: lastOf(sftLog, 'val'),
      webValLoss: lastOf(sftLog, 'val_val-web'),
      cryptoValLoss: lastOf(sftLog, 'val_val-crypto'),
    },
    sources: [
      { id: 'fineweb-edu', dataset: web.dataset, subset: web.subset, shards: web.shards.map((s) => ({ file: s.file, sha256: s.sha256 })), licence: web.licence },
      ...Object.entries(v2.sources).map(([id, s]) => ({ id, licence: s.licence })),
      { id: 'crypto-qa', sha256: mix.sources['crypto-qa'].sha256, licence: mix.sources['crypto-qa'].licence },
      { id: 'extra-qa', sha256: mix.sources['extra-qa'].sha256, licence: mix.sources['extra-qa'].licence },
      ...(inst ? [{ id: 'smoltalk', ...inst.sources.smoltalk }, { id: 'oasst2', ...inst.sources.oasst2 }] : []),
      { id: 'wikipedia', articles: mix.sources.wikipedia.articles.map((a) => ({ title: a.title, revid: a.revid })), licence: mix.sources.wikipedia.licence },
    ],
  },
};
const manifestJson = canonical(manifest);
const modelId = sha256(manifestJson);
await writeFile(`${OUT}/manifest.json`, manifestJson);
if (process.env.SET_LATEST === '1') {
  index.latest = VERSION;
  index.models[VERSION] = { id: modelId, path: `models/${VERSION}/manifest.json` };
  await writeFile('dist/models/index.json', canonical(index));
  console.log('dist/models/index.json now points at', VERSION);
}

console.log(`packed step ${step}: ${params.length} params, ${weights.length} bytes in ${chunks.length} chunks`);
console.log(`max quantization error ${err.toExponential(2)}`);
console.log(`model id ${modelId}`);
