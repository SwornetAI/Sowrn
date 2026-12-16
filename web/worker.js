// Runs the model off the main thread. Prompts stay inside this worker;
// nothing here makes a network request except loading the model files
// (from this server, or from chain over the public RPC).

import { loadModel, httpSource } from '../engine/loader.js';
import { chainSource, registryStatus } from '../engine/chain.js';
import { Generator } from '../engine/model.js';
import { createReceipt, commitment, replay } from '../engine/receipts.js';

let loaded = null;
// Older releases, loaded only to replay a receipt made with them.
const older = new Map();
let stopFlag = false;
const yieldNow = () => new Promise((r) => setTimeout(r, 0));

// Jobs run one at a time: a replay or a second question waits for the answer
// in progress, because they share the model's KV cache. Stop acts at once.
let queue = Promise.resolve();
self.onmessage = ({ origin, data: msg }) => {
  if (origin && origin !== self.location.origin) return;
  if (msg.type === 'stop') { stopFlag = true; return; }
  queue = queue.then(() => handle(msg));
};

async function handle(msg) {
  try {
    if (msg.type === 'load') {
      const progress = (p) => self.postMessage({ type: 'progress', ...p });
      let registry = null;
      if (msg.source === 'chain') {
        const c = msg.chain;
        const src = chainSource({ rpc: c.rpc, archive: c.contracts.SeedArchive, modelId: c.latest, publisher: c.publisher, ...c.models[c.latest] });
        loaded = await loadModel(src, src.manifestPath, progress);
        if (loaded.modelId !== c.latest) throw new Error('chain model id mismatch');
        registry = await registryStatus({ rpc: c.rpc, registry: c.contracts.SeedRegistry, modelId: c.latest }).catch(() => null);
      } else {
        loaded = await loadModel(httpSource(msg.root), msg.manifest, progress);
      }
      self.postMessage({ type: 'ready', manifest: loaded.manifest, modelId: loaded.modelId, source: msg.source, registry });
    } else if (msg.type === 'generate') {
      stopFlag = false;
      const { tokenizer, model, modelId } = loaded;
      const g = new Generator(model, tokenizer.encode(msg.prompt), msg.settings, tokenizer);
      const t0 = performance.now();
      while (!g.done && !stopFlag) {
        g.next();
        self.postMessage({ type: 'token', text: tokenizer.decode(g.out) });
        await yieldNow();
      }
      const output = tokenizer.decode(g.out);
      // A stopped answer cannot be replayed, so it gets no receipt.
      const receipt = stopFlag ? null : createReceipt({ modelId, prompt: msg.prompt, settings: g.o, output });
      self.postMessage({
        type: 'done', output, receipt, commitment: receipt && commitment(receipt),
        tokens: g.out.length, ms: performance.now() - t0,
      });
    } else if (msg.type === 'replay') {
      let target = loaded;
      const id = msg.receipt?.model;
      if (id && id !== loaded.modelId && msg.other) {
        if (!older.has(id)) older.set(id, await loadModel(httpSource(msg.other.root), msg.other.manifest));
        if (older.get(id).modelId === id) target = older.get(id);
      }
      self.postMessage({ type: 'replayed', result: { ...replay(target, msg.receipt), version: target.manifest.version } });
    }
  } catch (e) {
    self.postMessage({ type: 'error', message: e.message });
  }
}
