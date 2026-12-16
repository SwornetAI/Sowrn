// Byte-level BPE tokenizer.
// Ids 0..255 are raw bytes; id 256 + i is merge i. Text is split into
// chunks first, so merges never cross a word boundary.

const SPLIT = / ?[A-Za-z]+| ?[0-9]{1,3}| ?[^\sA-Za-z0-9]+|\s+(?!\S)|\s+/g;

export function splitChunks(text) {
  return text.match(SPLIT) || [];
}

export class Tokenizer {
  constructor(merges) {
    this.merges = merges; // array of [a, b]
    this.rank = new Map();
    this.bytes = [];
    for (let i = 0; i < 256; i++) this.bytes.push(new Uint8Array([i]));
    merges.forEach(([a, b], i) => {
      this.rank.set(a * 65536 + b, i);
      const x = this.bytes[a], y = this.bytes[b];
      const m = new Uint8Array(x.length + y.length);
      m.set(x); m.set(y, x.length);
      this.bytes.push(m);
    });
    this.cache = new Map();
    this.enc = new TextEncoder();
  }

  get vocabSize() {
    return 256 + this.merges.length;
  }

  encodeChunk(chunk) {
    const hit = this.cache.get(chunk);
    if (hit) return hit;
    let ids = Array.from(this.enc.encode(chunk));
    while (ids.length > 1) {
      let best = -1, bestRank = Infinity;
      for (let i = 0; i < ids.length - 1; i++) {
        const r = this.rank.get(ids[i] * 65536 + ids[i + 1]);
        if (r !== undefined && r < bestRank) { bestRank = r; best = i; }
      }
      if (best < 0) break;
      const [a, b] = this.merges[bestRank];
      const id = 256 + bestRank;
      const out = [];
      for (let i = 0; i < ids.length; i++) {
        if (i < ids.length - 1 && ids[i] === a && ids[i + 1] === b) { out.push(id); i++; }
        else out.push(ids[i]);
      }
      ids = out;
    }
    if (this.cache.size < 200000) this.cache.set(chunk, ids);
    return ids;
  }

  encode(text) {
    const out = [];
    for (const c of splitChunks(text)) for (const id of this.encodeChunk(c)) out.push(id);
    return out;
  }

  decodeBytes(ids) {
    let n = 0;
    for (const id of ids) n += this.bytes[id].length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const id of ids) { out.set(this.bytes[id], o); o += this.bytes[id].length; }
    return out;
  }

  decode(ids) {
    return new TextDecoder().decode(this.decodeBytes(ids));
  }
}

// Learn merges from text. Ties break on the smaller pair key, so the
// result is the same on every machine.
export function trainMerges(text, numMerges, log = () => {}) {
  const freq = new Map();
  for (const c of splitChunks(text)) freq.set(c, (freq.get(c) || 0) + 1);
  const enc = new TextEncoder();
  const words = [];
  const counts = [];
  for (const [w, f] of freq) { words.push(Array.from(enc.encode(w))); counts.push(f); }

  const merges = [];
  for (let m = 0; m < numMerges; m++) {
    const pairs = new Map();
    for (let w = 0; w < words.length; w++) {
      const ids = words[w], f = counts[w];
      for (let i = 0; i < ids.length - 1; i++) {
        const k = ids[i] * 65536 + ids[i + 1];
        pairs.set(k, (pairs.get(k) || 0) + f);
      }
    }
    let bestKey = -1, bestCount = 0;
    for (const [k, c] of pairs) {
      if (c > bestCount || (c === bestCount && k < bestKey)) { bestCount = c; bestKey = k; }
    }
    if (bestCount < 2) break;
    const a = Math.floor(bestKey / 65536), b = bestKey % 65536;
    const id = 256 + merges.length;
    merges.push([a, b]);
    for (let w = 0; w < words.length; w++) {
      const ids = words[w];
      if (ids.length < 2) continue;
      let changed = false;
      const out = [];
      for (let i = 0; i < ids.length; i++) {
        if (i < ids.length - 1 && ids[i] === a && ids[i + 1] === b) { out.push(id); i++; changed = true; }
        else out.push(ids[i]);
      }
      if (changed) words[w] = out;
    }
    if (m % 64 === 0) log(`merge ${m}/${numMerges} count=${bestCount}`);
  }
  return merges;
}
