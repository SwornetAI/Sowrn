// Swornet v0.1, run from Bitcoin alone. Bundled into one HTML inscription by
// tools/bitcoin/build-runner.mjs. Every byte it uses is another inscription:
// the manifest (its sha256 is the model id), eight weight parts and the
// tokenizer. Each block is checked against the manifest before use.

import { loadModel } from '../../engine/loader.js';
import { Generator } from '../../engine/model.js';

const MODEL_ID = '99d27acd31afdc384fcd802d77724889d98b93d5fbb95e8b565791acb12bd664';
const MANIFEST = '8329ae956cc5cb38240cf344e4b15c1514ed77a32208c10a4a73c61066673282i0';
const WEIGHTS = [
  '6770ad5f183dadf86b37affeadbeee01b87785f76f07e9d88a598a51b517c6d6i0',
  '638dc58700b3b98dfbcad19431c24c8d384faedbd59653f8b65eaf69490d9692i0',
  '432429f085a0513fd6be5ff81934ce9d64513a129333cb01b30398d021390fb1i0',
  '64bb93077e62666340c18caf2940cb63b536ea1f8b8c8c857bc9c37bd5876ad7i0',
  '987a92c307088b6b1e149749e0936a077c6bd905ed0a2daca7c661fcded40735i0',
  '5409ba00787d52cd64423f3ce870885281779eed4a6b87bce74d36453bb97a38i0',
  '9019b64c9752e848f91b6f0bc3e517d3dbdbd2478be31fbf1da3f6d023354aa3i0',
  '94d96a65b7444ae73ec37469e9358a38043b6f09658dfc2bba42ef3910a44986i0',
];
const TOKENIZER = '24553a69af1b6f207898c5df29cc01375510f823c61942f0f859e5985e1cb8aai0';

// An ord server serves every inscription at /content/<id>. Off ordinals.com
// (a marketplace preview, a saved copy) ordinals.com is tried as well.
const BASES = ['/content/', 'https://ordinals.com/content/'];

const $ = (id) => document.getElementById(id);
const log = (text, ok) => {
  const li = document.createElement('li');
  li.textContent = text;
  if (ok) li.className = 'ok';
  $('log').append(li);
  return li;
};

async function content(id) {
  let last;
  for (const base of BASES) {
    try {
      const r = await fetch(base + id);
      if (r.ok) return new Uint8Array(await r.arrayBuffer());
      last = new Error(`HTTP ${r.status}`);
    } catch (e) { last = e; }
  }
  throw new Error(`${id.slice(0, 10)}…: ${last?.message || 'not found'}`);
}

function fromBase64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function load() {
  const manifestBytes = await content(MANIFEST);
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
  log(`Manifest: inscription ${MANIFEST.slice(0, 8)}…`, true);

  const weights = new Uint8Array(manifest.weights.bytes);
  for (let i = 0; i < WEIGHTS.length; i++) {
    const line = log(`Weights part ${i + 1} of ${WEIGHTS.length}: reading`);
    const part = JSON.parse(new TextDecoder().decode(await content(WEIGHTS[i])));
    const data = fromBase64(part.data);
    if (part.offset < 0 || part.offset + data.length > weights.length) throw new Error(`part ${i + 1} is out of range`);
    weights.set(data, part.offset);
    line.textContent = `Weights part ${i + 1} of ${WEIGHTS.length}: ${data.length.toLocaleString('en-US')} bytes`;
    line.className = 'ok';
  }
  const tokenizer = await content(TOKENIZER);
  log('Tokenizer: read', true);

  // The manifest names each block by path; serve those paths from the bytes
  // just read, and let the loader check every hash.
  const files = new Map([['manifest.json', manifestBytes], [manifest.tokenizer.path, tokenizer]]);
  let at = 0;
  for (const c of manifest.weights.chunks) { files.set(c.path, weights.subarray(at, at + c.bytes)); at += c.bytes; }
  const source = { ahead: 1, get: async (path) => { if (!files.has(path)) throw new Error(`no ${path}`); return files.get(path); } };

  const check = log(`Checking blocks: 0 of ${manifest.weights.chunks.length}`);
  const loaded = await loadModel(source, 'manifest.json', ({ done, total }) => { check.textContent = `Checking blocks: ${done} of ${total} match the manifest`; });
  check.className = 'ok';
  if (loaded.modelId !== MODEL_ID) throw new Error('the manifest is not Swornet v0.1');
  log(`Model id ${MODEL_ID.slice(0, 16)}…: every block, the tokenizer and the weights hash match`, true);
  return loaded;
}

let loaded = null;
let stop = false;

async function run() {
  const text = $('prompt').value;
  stop = false;
  $('go').hidden = true;
  $('stop').hidden = false;
  const out = $('out');
  out.textContent = text;
  const { model, tokenizer } = loaded;
  const g = new Generator(model, tokenizer.encode(text), { maxTokens: 96 });
  while (!g.done && !stop) {
    g.next();
    out.textContent = text + tokenizer.decode(g.out);
    await new Promise((r) => setTimeout(r, 0));
  }
  $('go').hidden = false;
  $('stop').hidden = true;
}

$('go').addEventListener('click', run);
$('stop').addEventListener('click', () => { stop = true; });
$('prompt').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !$('go').disabled && !$('go').hidden) run(); });

load().then((l) => {
  loaded = l;
  $('go').disabled = false;
  $('state').textContent = 'Ready. Swornet v0.1 continues the text you give it.';
}, (e) => {
  $('state').textContent = `Could not load: ${e.message}`;
  $('state').className = 'bad';
});
