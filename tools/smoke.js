// End-to-end check of a packed release: load and verify every piece,
// generate, make a receipt, replay it from its link form.
import { readFile } from 'node:fs/promises';
import { loadModel } from '../engine/loader.js';
import { generate } from '../engine/model.js';
import { createReceipt, encodeReceipt, decodeReceipt, replay, commitment } from '../engine/receipts.js';

const fileSource = { get: async (p) => new Uint8Array(await readFile(`dist/${p}`)) };
const idx = JSON.parse(await readFile('dist/models/index.json', 'utf8'));
const t0 = Date.now();
const loaded = await loadModel(fileSource, idx.models[idx.latest].path);
console.log(`loaded ${loaded.manifest.parameters} params in ${Date.now() - t0}ms, id ${loaded.modelId.slice(0, 16)}`);

const prompt = process.argv[2] || 'The liberty of the individual';
const settings = { ...loaded.manifest.sampling };
const t1 = Date.now();
const ids = generate(loaded.model, loaded.tokenizer.encode(prompt), settings);
const ms = Date.now() - t1;
const output = loaded.tokenizer.decode(ids);
console.log(`${ids.length} tokens in ${ms}ms (${(ids.length / (ms / 1000)).toFixed(0)}/s)`);
console.log(`> ${prompt}${output}`);

const r = createReceipt({ modelId: loaded.modelId, prompt, settings, output });
const res = replay(loaded, decodeReceipt(encodeReceipt(r)));
console.log(`replay match: ${res.matches}, commitment ${commitment(r).slice(0, 16)}`);
