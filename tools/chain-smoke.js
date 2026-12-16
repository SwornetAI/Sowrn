// Loads the latest Seed release straight from chain, verifies it, checks the
// registry and generates. Run: node --use-system-ca tools/chain-smoke.js
import { readFile } from 'node:fs/promises';
import { chainSource, registryStatus } from '../engine/chain.js';
import { loadModel } from '../engine/loader.js';
import { generate, DEFAULT_SAMPLING } from '../engine/model.js';

const cfg = JSON.parse(await readFile(new URL('../dist/chain.json', import.meta.url), 'utf8'));
const m = cfg.models[cfg.latest];
const t0 = Date.now();
const src = chainSource({ rpc: cfg.rpc, archive: cfg.contracts.SeedArchive, modelId: cfg.latest, publisher: cfg.publisher, ...m });
const loaded = await loadModel(src, src.manifestPath);
console.log(`loaded from chain ${cfg.chainId} in ${Date.now() - t0}ms, id ${loaded.modelId.slice(0, 16)} (expected ${cfg.latest.slice(0, 16)})`);
if (loaded.modelId !== cfg.latest) throw new Error('model id mismatch');
const reg = await registryStatus({ rpc: cfg.rpc, registry: cfg.contracts.SeedRegistry, modelId: cfg.latest });
console.log('registry:', reg);
const ids = generate(loaded.model, loaded.tokenizer.encode('The liberty of the individual'), DEFAULT_SAMPLING);
const text = loaded.tokenizer.decode(ids);
console.log('>', text.slice(0, 200).replace(/\n/g, ' '));
