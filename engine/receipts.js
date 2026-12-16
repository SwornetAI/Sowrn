// Receipts: a private, replayable record of one answer.
//
// The receipt holds the model id, the prompt, the sampling settings, the
// output and a random salt. Only its commitment, sha256(canonical(receipt)),
// ever needs to leave the device or go on-chain. The salt stops anyone
// from guessing a short prompt from the commitment. Whoever holds the full
// receipt can reveal it, and anyone can then replay it bit for bit.

import { sha256, toHex } from './sha256.js';
import { canonical } from './format.js';
import { generate } from './model.js';

const SETTINGS = ['temperature', 'topP', 'repPenalty', 'maxTokens', 'seed'];

// stop is only recorded when it was used, so receipts made before it
// existed keep the exact same bytes and commitment.
export function pickSettings(o) {
  const s = {};
  for (const k of SETTINGS) s[k] = o[k];
  if (typeof o.stop === 'string' && o.stop) s.stop = o.stop;
  return s;
}

export function createReceipt({ modelId, prompt, settings, output }) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  return { v: 1, model: modelId, prompt, settings: pickSettings(settings), output, salt: toHex(salt), at: Math.floor(Date.now() / 1000) };
}

export function commitment(receipt) {
  return sha256(canonical(receipt));
}

const b64url = {
  encode(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  decode(s) {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  },
};

// Receipts travel in the URL fragment, which browsers never send to a server.
export function encodeReceipt(receipt) {
  return b64url.encode(canonical(receipt));
}

export function decodeReceipt(s) {
  return JSON.parse(b64url.decode(s));
}

// Re-run the receipt on a loaded model. Returns what matched.
export function replay(loaded, receipt) {
  const sameModel = receipt.model === loaded.modelId;
  const ids = loaded.tokenizer.encode(receipt.prompt);
  const out = generate(loaded.model, ids, receipt.settings, loaded.tokenizer);
  const text = loaded.tokenizer.decode(out);
  return {
    sameModel,
    output: text,
    matches: sameModel && text === receipt.output,
    commitment: commitment(receipt),
  };
}
