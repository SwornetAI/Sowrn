// Pack a checkpoint into a release: quantized weights split into 64 KB
// chunks, the tokenizer, and a manifest that hashes everything. The
// manifest hash is the model id that gets anchored on-chain.
//
// Usage: node train/pack.js [step]   (default: latest checkpoint)

import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { DEFAULT_CONFIG } from '../engine/model.js';
import { quantize, dequantize, chunk, canonical } from '../engine/format.js';
import { sha256, sha256Typed } from '../engine/sha256.js';

const VERSION = process.env.VERSION || '0.1.0';
const OUT = `dist/models/${VERSION}`;

const meta = JSON.parse(await readFile('data/ckpt/latest.json', 'utf8'));
const step = Number(process.argv[2] || meta.step);
const cfg = { ...DEFAULT_CONFIG, ...meta.cfg };
const raw = await readFile(`data/ckpt/params-${step}.bin`);
const params = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));

const weights = quantize(cfg, params);
const deq = dequantize(cfg, weights);
let err = 0;
for (let i = 0; i < params.length; i++) err = Math.max(err, Math.abs(params[i] - deq[i]));

const tokenizerJson = await readFile('data/tokenizer.json', 'utf8');
const corpus = JSON.parse(await readFile('data/corpus-sources.json', 'utf8'));
const log = (await readFile('data/train-log.jsonl', 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
const atStep = log.filter((r) => r.step <= step);
const last = [...atStep].reverse().find((r) => r.loss !== undefined);
const lastVal = [...atStep].reverse().find((r) => r.val !== undefined);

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
  parent: process.env.PARENT || null,
  config: cfg,
  parameters: params.length,
  weights: { format: 'seed-weights/1', bytes: weights.length, sha256: sha256(weights), chunks },
  dequantizedSha256: sha256Typed(deq),
  tokenizer: { path: 'tokenizer.json', sha256: sha256(tokenizerJson) },
  sampling: { temperature: 0.7, topP: 0.9, repPenalty: 1.1, maxTokens: 96, seed: 42 },
  training: {
    contract: 'seed-train/1',
    steps: step,
    batch: 32,
    finalCheckpointSha256: meta.step === step ? meta.paramsSha256 : last?.paramsSha256 ?? null,
    trainLoss: last?.loss ?? null,
    valLoss: lastVal?.val ?? null,
    corpusSha256: corpus.sha256,
    sources: corpus.sources.map(({ id, title }) => ({ gutenberg: id, title })),
    licence: 'All training texts are public domain in the United States.',
  },
};
const manifestJson = canonical(manifest);
const modelId = sha256(manifestJson);
await writeFile(`${OUT}/manifest.json`, manifestJson);
let index = { latest: VERSION, models: {} };
try { index = JSON.parse(await readFile('dist/models/index.json', 'utf8')); } catch { /* first release */ }
index.latest = VERSION;
index.models[VERSION] = { id: modelId, path: `models/${VERSION}/manifest.json` };
await writeFile('dist/models/index.json', canonical(index));

console.log(`packed step ${step}: ${params.length} params, ${weights.length} bytes in ${chunks.length} chunks`);
console.log(`max quantization error ${err.toExponential(2)}`);
console.log(`model id ${modelId}`);
