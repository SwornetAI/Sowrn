// Ask a release a fixed list of questions, the way the site does.
// node eval/ask.mjs [version] [questions.json] > eval/results/<name>.txt
import { readFile } from 'node:fs/promises';
import { loadModel } from '../engine/loader.js';
import { generate } from '../engine/model.js';
import { shapePrompt } from '../engine/prompt.js';

const fileSource = { get: async (p) => new Uint8Array(await readFile(`dist/${p}`)) };
const idx = JSON.parse(await readFile('dist/models/index.json', 'utf8'));
const version = process.argv[2] || idx.latest;
const qs = JSON.parse(await readFile(process.argv[3] || 'eval/crypto-questions.json', 'utf8'));
const loaded = await loadModel(fileSource, idx.models[version]?.path || `models/${version}/manifest.json`);
let hits = 0;
for (const item of qs) {
  const q = typeof item === 'string' ? item : item.q;
  const s = shapePrompt(q, loaded.manifest);
  const settings = { ...loaded.manifest.sampling, ...(process.env.SAMPLE_TEMP ? { temperature: Number(process.env.SAMPLE_TEMP) } : {}), ...(s.stop ? { stop: s.stop } : {}) };
  const out = loaded.tokenizer.decode(generate(loaded.model, loaded.tokenizer.encode(s.prompt), settings, loaded.tokenizer));
  const answer = out.split('\n\n')[0].trim();
  // Scored sets carry "ok": regexes, any one of which marks the answer right.
  const ok = item.ok ? item.ok.some((r) => new RegExp(r, 'i').test(answer)) : null;
  if (ok) hits++;
  console.log(`Q: ${q}\nA: ${answer}${ok === null ? '' : ok ? '\n[ok]' : '\n[miss]'}\n`);
}
if (qs.some((x) => x.ok)) console.log(`SCORE ${hits}/${qs.length}`);
