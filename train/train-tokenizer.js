// Learn the BPE merges from the corpus and tokenize it once.
// Output: data/tokenizer.json and data/tokens.bin (Uint16, little-endian).

import { readFile, writeFile } from 'node:fs/promises';
import { Tokenizer, trainMerges } from '../engine/tokenizer.js';
import { sha256, sha256Typed } from '../engine/sha256.js';

const VOCAB = Number(process.env.VOCAB || 1024);

const text = await readFile('data/corpus.txt', 'utf8');
const t0 = Date.now();
const merges = trainMerges(text, VOCAB - 256, (m) => process.stdout.write(`\r${m}   `));
console.log(`\nlearned ${merges.length} merges in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

const tok = new Tokenizer(merges);
const ids = Uint16Array.from(tok.encode(text));
if (tok.decode(Array.from(ids.subarray(0, 5000))) !== tok.decode(tok.encode(tok.decode(Array.from(ids.subarray(0, 5000)))))) {
  throw new Error('tokenizer round-trip failed');
}
await writeFile('data/tokenizer.json', JSON.stringify({ version: 1, merges }));
await writeFile('data/tokens.bin', new Uint8Array(ids.buffer));
console.log(`tokens: ${ids.length} (${(text.length / ids.length).toFixed(2)} chars/token)`);
console.log(`tokenizer sha256 ${sha256(JSON.stringify({ version: 1, merges }))}`);
console.log(`tokens sha256 ${sha256Typed(ids)}`);
