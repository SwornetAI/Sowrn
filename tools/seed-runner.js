// Run Swornet on the server without blocking it. The weights load and the
// tokens are generated in a worker thread; the main thread keeps the verified
// manifest and tokenizer (both cheap) and talks to the worker by message.
//
// One job runs at a time (one model, one core). Jobs wait in a short queue;
// a full queue is refused at once, and a job that runs past its time limit
// restarts the worker, so a stuck generation cannot hold the server.

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256 } from '../engine/sha256.js';
import { Tokenizer } from '../engine/tokenizer.js';
import { loadModel } from '../engine/loader.js';
import { generate } from '../engine/model.js';

const fileSource = (dist) => ({ get: async (p) => new Uint8Array(await readFile(join(dist, p))) });

export class BusyError extends Error {
  constructor(message) { super(message); this.code = 503; }
}

/**
 * Load the release at dist/<manifestPath> and start its worker.
 * Resolves once the worker has verified the weights.
 * @returns {Promise<{ manifest, modelId, tokenizer, run(promptIds, settings) => Promise<number[]>, close() }>}
 */
export async function startSeedRunner({ dist, manifestPath, maxQueue = 8, timeoutMs = 120_000 }) {
  const source = fileSource(dist);
  const manifestText = new TextDecoder().decode(await source.get(manifestPath));
  const manifest = JSON.parse(manifestText);
  const modelId = sha256(manifestText);
  const base = manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1);
  const tokBytes = await source.get(base + manifest.tokenizer.path);
  if (sha256(tokBytes) !== manifest.tokenizer.sha256) throw new Error('tokenizer hash mismatch');
  const tokenizer = new Tokenizer(JSON.parse(new TextDecoder().decode(tokBytes)).merges);

  let worker = null;
  let ready = null;
  let current = null; // { job, timer }
  const queue = [];
  let nextId = 1;
  let closed = false;
  let broken = null; // set when a fresh worker could not load the model: no more restarts

  const spawn = () => {
    worker = new Worker(new URL(import.meta.url), { workerData: { seedRunner: true, dist, manifestPath } });
    const w = worker;
    ready = new Promise((resolve, reject) => {
      w.once('message', (m) => {
        if (m.error) return reject(new Error(m.error));
        if (m.modelId !== modelId) return reject(new Error('worker loaded a different model'));
        w.loaded = true;
        resolve();
      });
      w.once('error', reject);
    });
    ready.catch(() => {});
    w.on('message', (m) => {
      if (m.ready || !current || m.id !== current.job.id) return;
      const { job, timer } = current;
      clearTimeout(timer);
      current = null;
      if (m.error) job.reject(new Error(m.error)); else job.resolve(m.ids);
      pump();
    });
    w.on('error', (e) => fail(w, e));
    w.on('exit', (code) => { if (!closed) fail(w, new Error(`seed worker exited (${code})`)); });
  };

  // The worker died or hung: fail the running job, start a fresh worker.
  const fail = (w, err) => {
    if (w !== worker) return;
    if (current) { clearTimeout(current.timer); current.job.reject(err); current = null; }
    worker = null;
    w.terminate().catch(() => {});
    if (closed) return;
    if (!w.loaded) { // it never loaded: restarting would only fail again
      broken = err;
      queue.splice(0).forEach((j) => j.reject(err));
      return;
    }
    spawn();
    pump();
  };

  const pump = async () => {
    if (current || !queue.length || closed) return;
    const job = queue.shift();
    const w = worker;
    current = { job, timer: null };
    try { await ready; } catch (e) {
      current = null;
      job.reject(e);
      queue.splice(0).forEach((j) => j.reject(e));
      return;
    }
    if (w !== worker || current?.job !== job) return;
    current.timer = setTimeout(() => fail(w, new Error('generation timed out')), timeoutMs);
    w.postMessage({ id: job.id, promptIds: job.promptIds, settings: job.settings });
  };

  spawn();
  try { await ready; } catch (e) { closed = true; worker?.terminate().catch(() => {}); throw e; }

  return {
    manifest, modelId, tokenizer,
    get pending() { return queue.length + (current ? 1 : 0); },
    /**
     * Generate in the worker. `priority` jobs (paid ones) go ahead of the
     * others and have their own share of the queue, so free traffic cannot
     * crowd them out.
     */
    run(promptIds, settings, { priority = false } = {}) {
      if (closed) return Promise.reject(new Error('seed runner is closed'));
      if (broken) return Promise.reject(broken);
      const paid = queue.filter((j) => j.priority).length;
      const full = priority ? paid >= maxQueue : queue.length - paid >= maxQueue;
      if (full) return Promise.reject(new BusyError('Swornet is busy; try again in a minute.'));
      return new Promise((resolve, reject) => {
        const job = { id: nextId++, promptIds: Array.from(promptIds), settings, priority, resolve, reject };
        if (priority) queue.splice(paid, 0, job); else queue.push(job);
        pump();
      });
    },
    async close() {
      closed = true;
      const err = new Error('seed runner is closed');
      queue.splice(0).forEach((j) => j.reject(err));
      if (current) { clearTimeout(current.timer); current.job.reject(err); current = null; }
      if (worker) await worker.terminate();
    },
  };
}

// ---- worker side ----
if (!isMainThread && workerData?.seedRunner) {
  try {
    const { model, tokenizer, modelId } = await loadModel(fileSource(workerData.dist), workerData.manifestPath);
    parentPort.on('message', ({ id, promptIds, settings }) => {
      try {
        parentPort.postMessage({ id, ids: generate(model, promptIds, settings, tokenizer) });
      } catch (e) {
        parentPort.postMessage({ id, error: e.message });
      }
    });
    parentPort.postMessage({ ready: true, modelId });
  } catch (e) {
    parentPort.postMessage({ ready: true, error: e.message });
  }
}
