// Check every release in dist/models against its manifest: the tokenizer and
// every weight piece must match their SHA-256, the pieces must add up to the
// weights hash, and the index must list each release under its model id.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../engine/sha256.js';

const DIST = 'dist';
const index = JSON.parse(readFileSync(join(DIST, 'models/index.json'), 'utf8'));
let failed = false;
for (const [version, entry] of Object.entries(index.models)) {
  const text = readFileSync(join(DIST, entry.path), 'utf8');
  const m = JSON.parse(text);
  const base = join(DIST, entry.path, '..');
  const errors = [];
  if (sha256(text) !== entry.id) errors.push('manifest hash is not the model id');
  if (sha256(readFileSync(join(base, m.tokenizer.path))) !== m.tokenizer.sha256) errors.push('tokenizer hash mismatch');
  const all = new Uint8Array(m.weights.bytes);
  let o = 0;
  for (const c of m.weights.chunks) {
    const data = readFileSync(join(base, c.path));
    if (data.length !== c.bytes || sha256(data) !== c.sha256) errors.push(`${c.path} mismatch`);
    all.set(data.subarray(0, Math.max(0, Math.min(data.length, all.length - o))), o);
    o += data.length;
  }
  if (o !== m.weights.bytes) errors.push(`pieces add up to ${o} bytes, manifest says ${m.weights.bytes}`);
  else if (sha256(all) !== m.weights.sha256) errors.push('weights hash mismatch');
  console.log(`${version} ${entry.id.slice(0, 12)} ${m.weights.chunks.length} pieces ${errors.length ? 'FAIL' : 'OK'}`);
  for (const e of errors) console.log(`  ${e}`);
  failed ||= errors.length > 0;
}
if (!index.models[index.latest]) { console.log(`latest ${index.latest} is not in the index`); failed = true; }
process.exit(failed ? 1 : 0);
