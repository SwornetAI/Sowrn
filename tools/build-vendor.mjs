// Dev tool: bundle the browser side of the holder layer into one ES module,
// web/vendor/seed-holders.js, so the site loads nothing from third parties.
//   node tools/build-vendor.mjs
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const entry = `
export { Identity } from '@semaphore-protocol/identity';
export { Group } from '@semaphore-protocol/group';
export { generateProof } from '@semaphore-protocol/proof';
export { Transaction, addr } from 'micro-eth-signer';
export * from './engine/holders.js';
export * as stealth from './engine/stealth.js';
`;
await build({
  stdin: { contents: entry, resolveDir: process.cwd(), sourcefile: 'seed-holders-entry.js', loader: 'js' },
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true, legalComments: 'eof',
  outfile: 'web/vendor/seed-holders.js',
  define: { 'process.env.NODE_DEBUG': 'false', global: 'globalThis' },
  logLevel: 'warning',
});
const out = await readFile('web/vendor/seed-holders.js');
const sha = createHash('sha256').update(out).digest('hex');
await writeFile('web/vendor/seed-holders.sha256', `${sha}  seed-holders.js\n`);
console.log(`web/vendor/seed-holders.js ${(out.length / 1024).toFixed(0)} KB sha256 ${sha.slice(0, 16)}`);
