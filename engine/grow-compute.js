// One unit of Grow work: the gradient of one training sequence, computed
// exactly as train/worker.js does. Browsers, the Node client and the
// server's spot checks all call this, so an honest result is bit-identical
// everywhere and a single sha256 decides whether two results agree.

import { Trainer } from './train-core.js';
import { sha256Typed } from './sha256.js';

let cached = null;

/**
 * @param cfg     model config from the manifest
 * @param params  Float32Array of the current weights
 * @param tokens  Uint16Array or array of length ctx + 1
 * @param scale   1 / (batch * ctx), as in train.js
 * @returns {{ grad: Float32Array, loss: number, sha256: string }}
 */
export function computeGradient(cfg, params, tokens, scale, out = null) {
  const key = JSON.stringify(cfg);
  if (!cached || cached.key !== key) cached = { key, trainer: new Trainer(cfg, cfg.ctx) };
  const grad = out || new Float32Array(params.length);
  grad.fill(0);
  const seq = tokens instanceof Uint16Array ? tokens : Uint16Array.from(tokens);
  const loss = cached.trainer.lossAndGrad(params, seq, grad, scale);
  return { grad, loss, sha256: sha256Typed(grad) };
}

/** Loss only, for evaluation. */
export function computeLoss(cfg, params, tokens) {
  const key = JSON.stringify(cfg);
  if (!cached || cached.key !== key) cached = { key, trainer: new Trainer(cfg, cfg.ctx) };
  const scratch = new Float32Array(params.length);
  const seq = tokens instanceof Uint16Array ? tokens : Uint16Array.from(tokens);
  return cached.trainer.lossAndGrad(params, seq, scratch, 0);
}
