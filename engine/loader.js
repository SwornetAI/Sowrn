// Load a model release from any byte source (local files today, chain
// calldata or Bitcoin inscriptions later) and verify every piece before use.

import { sha256, sha256Typed } from './sha256.js';
import { dequantize } from './format.js';
import { Tokenizer } from './tokenizer.js';
import { Model } from './model.js';

// source.get(path) -> Promise<Uint8Array>
export async function loadModel(source, manifestPath, onProgress = () => {}) {
  const manifestBytes = await source.get(manifestPath);
  const manifestText = new TextDecoder().decode(manifestBytes);
  const manifest = JSON.parse(manifestText);
  const modelId = sha256(manifestText);
  const base = manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1);

  const tokBytes = await source.get(base + manifest.tokenizer.path);
  if (sha256(tokBytes) !== manifest.tokenizer.sha256) throw new Error('tokenizer hash mismatch');
  const tokenizer = new Tokenizer(JSON.parse(new TextDecoder().decode(tokBytes)).merges);

  const { chunks, bytes, sha256: weightsHash } = manifest.weights;
  const weights = new Uint8Array(bytes);
  // Fetch a few pieces ahead (one connection is often slower than the line),
  // but check and report them strictly in order.
  const AHEAD = source.ahead ?? 6;
  const pending = [];
  const fetchAt = (i) => {
    if (i >= chunks.length) return;
    pending[i] = source.get(base + chunks[i].path);
    pending[i].catch(() => {}); // a failure is reported when its turn comes
  };
  for (let i = 0; i < AHEAD; i++) fetchAt(i);
  let o = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const data = await pending[i];
    pending[i] = null;
    fetchAt(i + AHEAD);
    if (data.length !== c.bytes || sha256(data) !== c.sha256) throw new Error(`chunk ${i} failed verification`);
    weights.set(data, o);
    o += data.length;
    // piece: the verified bytes themselves, so a page can draw what it checked.
    onProgress({ done: i + 1, total: chunks.length, bytes: o, totalBytes: bytes, chunk: c, piece: data });
  }
  if (sha256(weights) !== weightsHash) throw new Error('weights hash mismatch');
  const params = dequantize(manifest.config, weights);
  if (sha256Typed(params) !== manifest.dequantizedSha256) throw new Error('dequantized weights hash mismatch');
  return { manifest, modelId, tokenizer, params, model: new Model(manifest.config, params) };
}

// Paths come from the manifest: plain relative names only, so a manifest can
// never point a fetch outside `root`.
const SAFE_PATH = /^(?!.*\.\.)[A-Za-z0-9._/-]+$/;

export function httpSource(root) {
  return {
    // Pieces are 64 KiB, so on a distant server each request is mostly
    // round trip: keep many in flight (HTTP/2 shares one connection).
    ahead: 24,
    // A dropped connection or a 5xx is retried a few times; the bytes are
    // hash-checked afterwards anyway, so a retry can never slip in bad data.
    async get(path) {
      if (!SAFE_PATH.test(path) || path.startsWith('/')) throw new Error(`refusing path ${JSON.stringify(path)}`);
      for (let attempt = 1; ; attempt++) {
        let res;
        try {
          res = await fetch(root + path);
        } catch (e) {
          if (attempt >= 4) throw new Error(`${path}: ${e.message}`);
          await new Promise((r) => setTimeout(r, 500 * attempt));
          continue;
        }
        if (res.ok) return new Uint8Array(await res.arrayBuffer());
        if (res.status < 500 || attempt >= 4) throw new Error(`${path}: HTTP ${res.status}`);
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    },
  };
}
