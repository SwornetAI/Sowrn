import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initParams, Model } from '../engine/model.js';
import { quantize, dequantize, chunk, canonical } from '../engine/format.js';
import { Tokenizer, trainMerges } from '../engine/tokenizer.js';
import { createReceipt, commitment, encodeReceipt, decodeReceipt, replay } from '../engine/receipts.js';
import { generate } from '../engine/model.js';
import { analyze } from '../web/scanner.js';

const TINY = { vocab: 300, dim: 16, layers: 2, heads: 2, ffn: 24, ctx: 32, ropeTheta: 10000, eps: 1e-5 };

test('quantize then dequantize is close and exact on reload', () => {
  const p = initParams(TINY, 5);
  const bytes = quantize(TINY, p);
  const a = dequantize(TINY, bytes);
  const b = dequantize(TINY, Uint8Array.from(bytes));
  assert.deepEqual(a, b);
  let err = 0;
  for (let i = 0; i < p.length; i++) err = Math.max(err, Math.abs(p[i] - a[i]));
  assert.ok(err < 1e-3, `max error ${err}`);
  assert.equal(chunk(bytes, 1000).reduce((n, c) => n + c.length, 0), bytes.length);
});

test('canonical JSON sorts keys', () => {
  assert.equal(canonical({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
});

test('a receipt replays to the same words and survives a link round trip', () => {
  const tok = new Tokenizer(trainMerges('the quick brown fox jumps over the lazy dog. '.repeat(20), 44));
  const cfg = { ...TINY, vocab: tok.vocabSize };
  const params = initParams(cfg, 9);
  const loaded = { modelId: 'abc', tokenizer: tok, model: new Model(cfg, params) };
  const settings = { temperature: 0.8, topP: 0.9, repPenalty: 1.1, maxTokens: 10, seed: 42 };
  const prompt = 'the quick';
  const output = tok.decode(generate(loaded.model, tok.encode(prompt), settings));
  const r = createReceipt({ modelId: 'abc', prompt, settings, output });
  const back = decodeReceipt(encodeReceipt(r));
  assert.equal(commitment(back), commitment(r));
  const res = replay({ ...loaded, model: new Model(cfg, params) }, back);
  assert.ok(res.matches);
  const forged = replay({ ...loaded, model: new Model(cfg, params) }, { ...back, output: `${output}!` });
  assert.ok(!forged.matches);
  assert.notEqual(commitment({ ...r, salt: '00' }), commitment(r));
});

test('privacy score reacts to leaks', () => {
  const a = '0x' + '1'.repeat(40);
  const clean = analyze({ address: a, nonce: 0, txs: [], errors: [] });
  assert.equal(clean.score, 100);
  const leaky = analyze({
    address: a, nonce: 80, errors: [],
    txs: [
      { from: '0xcex', fromName: 'Big Exchange', to: a, time: '2026-01-01' },
      ...Array.from({ length: 6 }, (_, i) => ({ from: a, to: '0xfriend', toName: null, time: `2026-02-0${i + 1}` })),
    ],
  });
  assert.ok(leaky.score < 50, `score ${leaky.score}`);
  assert.ok(leaky.findings.some((f) => f.title.includes('Big Exchange')));
});
