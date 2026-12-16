// Grow's own computer: recomputes disputed and spot-checked slots, and the
// validation loss. Runs off the server's main thread.
import { parentPort } from 'node:worker_threads';
import { computeGradient, computeLoss } from '../engine/grow-compute.js';

let current = null; // { step, cfg, params }

parentPort.on('message', (m) => {
  if (m.type === 'params') {
    current = { step: m.step, cfg: m.cfg, params: m.params };
    return;
  }
  if (!current || m.step !== current.step) {
    parentPort.postMessage({ id: m.id, error: 'stale' });
    return;
  }
  if (m.type === 'grad') {
    const { sha256, loss } = computeGradient(current.cfg, current.params, m.tokens, m.scale);
    parentPort.postMessage({ id: m.id, sha256, loss });
  } else if (m.type === 'eval') {
    let loss = 0;
    for (const seq of m.seqs) loss += computeLoss(current.cfg, current.params, seq);
    parentPort.postMessage({ id: m.id, loss });
  }
});
