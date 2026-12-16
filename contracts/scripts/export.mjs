// Export compiled bytecode, function selectors and event topics for the
// browser deploy page and the on-chain model loader. Run after `hardhat build`.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { keccak_256 } from '@noble/hashes/sha3.js';

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const sig = (s) => hex(keccak_256(new TextEncoder().encode(s)));

const out = {};
for (const name of ['SeedArchive', 'ReceiptAnchor', 'SeedRegistry']) {
  const art = JSON.parse(await readFile(`artifacts/contracts/${name}.sol/${name}.json`, 'utf8'));
  const selectors = {};
  const events = {};
  for (const item of art.abi) {
    const s = `${item.name}(${(item.inputs || []).map((i) => i.type).join(',')})`;
    if (item.type === 'function') selectors[item.name] = `0x${sig(s).slice(0, 8)}`;
    if (item.type === 'event') events[item.name] = `0x${sig(s)}`;
  }
  out[name] = { bytecode: art.bytecode, selectors, events, abi: art.abi };
}
await mkdir('../dist/deploy', { recursive: true });
await writeFile('../dist/deploy/contracts.json', JSON.stringify(out, null, 2));
for (const [n, c] of Object.entries(out)) console.log(n, (c.bytecode.length - 2) / 2, 'bytes', Object.keys(c.selectors).join(' '));
