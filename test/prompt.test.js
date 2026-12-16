import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initParams, Model, generate } from '../engine/model.js';
import { Tokenizer, trainMerges } from '../engine/tokenizer.js';
import { createReceipt, replay, pickSettings } from '../engine/receipts.js';
import { shapePrompt, QUESTION } from '../engine/prompt.js';

const TINY = { vocab: 300, dim: 16, layers: 2, heads: 2, ffn: 24, ctx: 64, ropeTheta: 10000, eps: 1e-5 };
const V02 = { prompting: { question: 'Question: {text}\nAnswer:' } };

test('questions are wrapped only for a model with a question template', () => {
  assert.deepEqual(shapePrompt('What is the sea?', V02), { prompt: 'Question: What is the sea?\nAnswer:', stop: '\n\n', question: true });
  assert.deepEqual(shapePrompt('The sea was', V02), { prompt: 'The sea was', stop: undefined, question: false });
  assert.deepEqual(shapePrompt('What is the sea?', { version: '0.1.0' }), { prompt: 'What is the sea?', stop: undefined, question: false });
  assert.ok(QUESTION.test('how do birds fly'));
  assert.ok(!QUESTION.test('The liberty of the individual'));
});

test('settings without stop keep the exact v0.1 receipt shape', () => {
  const s = { temperature: 0.7, topP: 0.9, repPenalty: 1.1, maxTokens: 96, seed: 42 };
  assert.deepEqual(pickSettings(s), s);
  assert.deepEqual(pickSettings({ ...s, stop: undefined }), s);
  assert.deepEqual(pickSettings({ ...s, stop: '\n\n' }), { ...s, stop: '\n\n' });
});

test('a stop string ends the answer, and the receipt replays to the same stop', () => {
  const text = 'Question: what is it?\nAnswer: it is a fox.\n\nQuestion: and the dog?\nAnswer: a dog.\n\n'.repeat(15);
  const tok = new Tokenizer(trainMerges(text, 40));
  const cfg = { ...TINY, vocab: tok.vocabSize };
  const params = initParams(cfg, 3);
  const loaded = { modelId: 'm', tokenizer: tok, model: new Model(cfg, params) };
  const prompt = 'Question: what?\nAnswer:';
  // Search a few seeds for one whose sample hits the stop before maxTokens.
  for (let seed = 1; seed < 200; seed++) {
    const settings = { temperature: 1.5, topP: 1, repPenalty: 1, maxTokens: 40, seed, stop: 'a' };
    const out = tok.decode(generate(loaded.model, tok.encode(prompt), settings, tok));
    if (!out.includes('a') || out.length > 39 * 8) continue;
    assert.ok(out.endsWith('a') || out.indexOf('a') >= out.length - 8, 'stops right after the stop string appears');
    const r = createReceipt({ modelId: 'm', prompt, settings, output: out });
    assert.equal(r.settings.stop, 'a');
    assert.ok(replay({ ...loaded, model: new Model(cfg, params) }, r).matches);
    return;
  }
  assert.fail('no seed produced the stop string');
});

test('a stop string without the tokenizer is refused', () => {
  const params = initParams(TINY, 1);
  assert.throws(() => generate(new Model(TINY, params), [1, 2], { stop: 'x' }), /tokenizer/);
});
