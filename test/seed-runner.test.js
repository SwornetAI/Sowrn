// The server's worker-thread runner gives the same tokens as generating in place,
// refuses work past its queue limit, and keeps the main thread free meanwhile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadModel } from '../engine/loader.js';
import { generate } from '../engine/model.js';
import { startSeedRunner } from '../tools/seed-runner.js';

const idx = JSON.parse(await readFile('dist/models/index.json', 'utf8'));
const manifestPath = idx.models[idx.latest].path;

test('seed runner: same output as in-place generation, main thread stays free', async () => {
  const runner = await startSeedRunner({ dist: 'dist', manifestPath, maxQueue: 1 });
  try {
    const local = await loadModel({ get: async (p) => new Uint8Array(await readFile(join('dist', p))) }, manifestPath);
    assert.equal(runner.modelId, local.modelId);
    const settings = { ...runner.manifest.sampling, maxTokens: 12, seed: 7 };
    const ids = runner.tokenizer.encode('Question: What is a blockchain?\nAnswer:');

    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 5);
    const first = runner.run(ids, settings);
    const second = runner.run(ids, { ...settings, seed: 8 }); // waits in the queue
    await assert.rejects(runner.run(ids, settings), (e) => e.code === 503); // queue is full
    const [a] = await Promise.all([first, second]);
    clearInterval(timer);

    assert.deepEqual(a, generate(local.model, ids, settings, local.tokenizer));
    assert.ok(ticks > 0, 'timers ran while the worker generated');
  } finally {
    await runner.close();
  }
});
