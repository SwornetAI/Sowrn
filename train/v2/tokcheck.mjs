// Check that engine/tokenizer.js encodes data/v2/val.txt to exactly the ids
// train/v2/bpe.py wrote to data/v2/val.bin.
import { readFileSync } from 'node:fs';
import { Tokenizer } from '../../engine/tokenizer.js';
const tok = new Tokenizer(JSON.parse(readFileSync('data/v2/tokenizer.json', 'utf8')).merges);
const text = readFileSync('data/v2/val.txt', 'utf8');
const raw = readFileSync('data/v2/val.bin');
const want = new Uint16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
const got = tok.encode(text);
let first = -1;
for (let i = 0; i < Math.max(got.length, want.length); i++) if (got[i] !== want[i]) { first = i; break; }
console.log(`js ${got.length} py ${want.length}`, first < 0 ? 'TOKENIZER MATCH' : `MISMATCH at ${first}: js ${got.slice(first, first + 5)} py ${want.slice(first, first + 5)}`);
const back = tok.decode(got);
console.log(back === text ? 'round trip ok' : 'round trip differs');
