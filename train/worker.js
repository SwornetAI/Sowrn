// Training worker: computes the gradient of one sequence into its own
// shared slot. The main thread sums slots in slot order, so the result
// does not depend on how many workers ran or which finished first.

import { parentPort, workerData } from 'node:worker_threads';
import { Trainer } from '../engine/train-core.js';

const { cfg, T, paramsSab, tokensSab, slotSabs } = workerData;
const params = new Float32Array(paramsSab);
const tokens = new Uint16Array(tokensSab);
const slots = slotSabs.map((s) => new Float32Array(s));
const trainer = new Trainer(cfg, T);
let scratch = null;

parentPort.on('message', ({ id, jobs, scale, gradless }) => {
  const losses = [];
  for (const { slot, offset } of jobs) {
    const seq = tokens.subarray(offset, offset + T + 1);
    let g;
    if (gradless) {
      scratch ||= new Float32Array(params.length);
      g = scratch;
    } else {
      g = slots[slot];
    }
    g.fill(0);
    losses.push({ slot, loss: trainer.lossAndGrad(params, seq, g, scale) });
  }
  parentPort.postMessage({ id, losses });
});
