// Property tests: random inputs against the parsers and encoders that see
// data from outside (chain calldata, hex from RPC, user text).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import fc from 'fast-check';
import { decodePublish } from '../engine/chain.js';
import { toHex, strip0x, uintWord } from '../engine/hex.js';
import { sha256 } from '../engine/sha256.js';
import { Tokenizer, trainMerges } from '../engine/tokenizer.js';
import { publishData } from '../web/deploy-encode.js';

const C = JSON.parse(await readFile(new URL('../dist/deploy/contracts.json', import.meta.url), 'utf8'));
const hex64 = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => Buffer.from(b).toString('hex'));
const RUNS = { numRuns: 300 };

test('toHex matches Buffer hex', () => {
  fc.assert(fc.property(fc.uint8Array({ maxLength: 512 }), (b) => toHex(b) === Buffer.from(b).toString('hex')), RUNS);
});

test('uintWord is 64 hex digits of the value', () => {
  fc.assert(fc.property(fc.bigInt({ min: 0n, max: (1n << 256n) - 1n }), (v) => {
    const w = uintWord(v);
    return w.length === 64 && BigInt(`0x${w}`) === v;
  }), RUNS);
});

test('sha256 matches node:crypto', () => {
  fc.assert(fc.property(fc.uint8Array({ maxLength: 300 }), (b) => sha256(b) === createHash('sha256').update(b).digest('hex')), RUNS);
});

test('decodePublish round-trips publishData', () => {
  fc.assert(fc.property(hex64, fc.nat({ max: 0xffffffff }), fc.uint8Array({ maxLength: 300 }), (id, index, data) => {
    const p = decodePublish(publishData(C, id, index, data));
    return p.manifest === id && p.index === index && Buffer.from(p.data).equals(Buffer.from(data));
  }), RUNS);
});

test('decodePublish returns null instead of throwing on any calldata', () => {
  const selector = strip0x(C.SeedArchive.selectors.publish);
  const junk = fc.oneof(
    fc.string({ maxLength: 400 }),
    fc.uint8Array({ maxLength: 300 }).map((b) => `0x${selector}${Buffer.from(b).toString('hex')}`),
    fc.tuple(fc.nat({ max: 400 }), fc.string({ maxLength: 40 })).map(([n, s]) => `0x${selector}${'0'.repeat(n)}${s}`),
  );
  fc.assert(fc.property(junk, (input) => {
    const p = decodePublish(input);
    return p === null || (typeof p.manifest === 'string' && p.data instanceof Uint8Array);
  }), { numRuns: 1000 });
});

test('tokenizer decode(encode(text)) gives the text back', () => {
  const tok = new Tokenizer(trainMerges('the quick brown fox jumps over the lazy dog. ¿qué? 数字 '.repeat(20), 60));
  fc.assert(fc.property(fc.string({ unit: 'grapheme', maxLength: 80 }), (s) => tok.decode(tok.encode(s)) === s), RUNS);
});
