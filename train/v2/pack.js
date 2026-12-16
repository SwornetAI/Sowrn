// Pack the v0.2 checkpoint (trained on a GPU by train/v2/train.py) into a
// release: int8 weights in 64 KB chunks, the v0.2 tokenizer and a manifest
// that hashes everything and records where the training text came from.
//
// Usage: node train/v2/pack.js [step]
//   reads data/v2/run/{latest.json,params-STEP.bin,train-log.jsonl}
//   writes dist/models/0.2.0/. dist/models/index.json changes only with
//   SET_LATEST=1, so the site keeps serving 0.1.0 until 0.2.0 is switched on.

import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { quantize, dequantize, chunk, canonical } from '../../engine/format.js';
import { sha256, sha256Typed } from '../../engine/sha256.js';

const VERSION = '0.2.0';
const OUT = `dist/models/${VERSION}`;
const RUN = 'data/v2/run';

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
const corpus = JSON.parse(await readFile('data/v2/sources.json', 'utf8'));
const books = JSON.parse(await readFile('data/corpus-sources.json', 'utf8'));
const log = (await readFile(`${RUN}/train-log.jsonl`, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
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
  parent: '99d27acd31afdc384fcd802d77724889d98b93d5fbb95e8b565791acb12bd664', // v0.1 model id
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
    note: 'Trained from scratch on one GPU with PyTorch (bf16). Not bit-exact replayable; the data, code and checkpoint hash are recorded instead.',
    code: 'train/v2/train.py',
    steps: step,
    batch: 128,
    context: cfg.ctx,
    tokensSeen: step * 128 * cfg.ctx,
    finalCheckpointSha256: meta.step === step ? meta.paramsSha256 : null,
    trainLoss: last?.loss ?? null,
    valLoss: lastVal?.val ?? null,
    corpusSha256: corpus.sha256,
    valSha256: corpus.valSha256,
    sources: Object.entries(corpus.sources).map(([id, s]) => ({ id, documents: s.documents, chars: s.chars, repeat: s.repeat, licence: s.licence })),
    books: books.sources.map(({ id, title }) => ({ gutenberg: id, title })),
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
