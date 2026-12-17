// Builds dist/bitcoin/runner.html: tools/bitcoin/runner.js and the engine it
// imports, bundled and minified into the page's one inline script.
//   node tools/bitcoin/build-runner.mjs
// Needs esbuild, fetched by npx on first run.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';

const js = execFileSync('npx', ['--yes', 'esbuild@0.25.9', 'tools/bitcoin/runner.js', '--bundle', '--minify', '--format=iife', '--target=es2020', '--legal-comments=none'], { encoding: 'utf8', shell: process.platform === 'win32' });
if (js.includes('</script')) throw new Error('bundle contains </script');
const html = readFileSync('tools/bitcoin/runner.html', 'utf8').replace('/*RUNNER*/', () => js.trim());
mkdirSync('dist/bitcoin', { recursive: true });
writeFileSync('dist/bitcoin/runner.html', html);
console.log(`dist/bitcoin/runner.html ${html.length} bytes, sha256 ${createHash('sha256').update(html).digest('hex')}`);
