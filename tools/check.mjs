// Syntax-check every JavaScript file in the repo with `node --check`.
// Generated bundles (web/vendor) and dependencies are skipped.
import { readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOTS = ['engine', 'web', 'tools', 'train', 'test', 'eval', 'contracts/scripts'];
const SKIP = new Set(['node_modules', 'vendor', 'zk', 'artifacts', 'cache']);

function* files(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (['.js', '.mjs'].includes(extname(p))) yield p;
  }
}

let n = 0;
const bad = [];
for (const root of ROOTS) {
  for (const f of files(root)) {
    n++;
    try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); } catch (e) { bad.push(`${f}\n${e.stderr}`); }
  }
}
if (bad.length) { console.error(bad.join('\n')); process.exit(1); }
console.log(`${n} files OK`);
