# Byte-level BPE for Seed v0.2, compatible with engine/tokenizer.js.
#
# Same chunking regex, same merge rule (highest pair count, ties on the
# smaller pair key a*65536+b) and the same encoder (apply the lowest-rank
# merge to every occurrence, left to right), so the browser encodes prompts
# exactly as the training data was encoded.
#
# Usage: py -3 train/v2/bpe.py            learn merges, encode corpus and val
#        py -3 train/v2/bpe.py encode     encode only (merges already learned)

import heapq, json, os, re, sys, time
from collections import Counter
from multiprocessing import Pool
from pathlib import Path

ROOT = os.path.join(os.path.dirname(__file__), '..', '..')
D = os.path.join(ROOT, 'data', 'v2')
VOCAB = int(os.environ.get('VOCAB', 4096))
SAMPLE = int(os.environ.get('SAMPLE_MB', 160)) * 1_000_000
SPLIT = re.compile(r' ?[A-Za-z]+| ?[0-9]{1,3}| ?[^\sA-Za-z0-9]+|\s+(?!\S)|\s+')


def learn(text, n_merges):
    freq = Counter(SPLIT.findall(text))
    words = [list(w.encode('utf-8')) for w in freq]
    counts = list(freq.values())
    pc = Counter()
    where = {}
    for wi, ids in enumerate(words):
        f = counts[wi]
        for i in range(len(ids) - 1):
            k = ids[i] * 65536 + ids[i + 1]
            pc[k] += f
            where.setdefault(k, set()).add(wi)
    heap = [(-c, k) for k, c in pc.items()]
    heapq.heapify(heap)
    merges = []
    t0 = time.time()
    while len(merges) < n_merges and heap:
        c, k = heapq.heappop(heap)
        c = -c
        if pc.get(k, 0) != c:
            continue  # stale entry
        if c < 2:
            break
        a, b = divmod(k, 65536)
        new = 256 + len(merges)
        merges.append([a, b])
        touched = Counter()
        for wi in list(where.get(k, ())):
            ids = words[wi]
            f = counts[wi]
            for i in range(len(ids) - 1):
                kk = ids[i] * 65536 + ids[i + 1]
                pc[kk] -= f
                touched[kk] += 0
            out, i = [], 0
            while i < len(ids):
                if i < len(ids) - 1 and ids[i] == a and ids[i + 1] == b:
                    out.append(new); i += 2
                else:
                    out.append(ids[i]); i += 1
            words[wi] = out
            for i in range(len(out) - 1):
                kk = out[i] * 65536 + out[i + 1]
                pc[kk] += f
                touched[kk] += 0
                where.setdefault(kk, set()).add(wi)
        for kk in touched:
            if pc[kk] > 0:
                heapq.heappush(heap, (-pc[kk], kk))
            else:
                pc.pop(kk, None)
        if len(merges) % 256 == 0:
            print(f'merge {len(merges)}/{n_merges} count={c} {time.time() - t0:.0f}s', flush=True)
    return merges


class Enc:
    def __init__(self, merges):
        self.rank = {a * 65536 + b: i for i, (a, b) in enumerate(merges)}
        self.merges = merges
        self.cache = {}

    def chunk(self, s):
        hit = self.cache.get(s)
        if hit is not None:
            return hit
        ids = list(s.encode('utf-8'))
        rank = self.rank
        while len(ids) > 1:
            best, best_r = -1, None
            for i in range(len(ids) - 1):
                r = rank.get(ids[i] * 65536 + ids[i + 1])
                if r is not None and (best_r is None or r < best_r):
                    best_r, best = r, i
            if best < 0:
                break
            a, b = self.merges[best_r]
            new = 256 + best_r
            out, i = [], 0
            while i < len(ids):
                if i < len(ids) - 1 and ids[i] == a and ids[i + 1] == b:
                    out.append(new); i += 2
                else:
                    out.append(ids[i]); i += 1
            ids = out
        if len(self.cache) < 500_000:
            self.cache[s] = ids
        return ids

    def encode(self, text):
        out = []
        for c in SPLIT.findall(text):
            out.extend(self.chunk(c))
        return out


_enc = None
def _init(merges):
    global _enc
    _enc = Enc(merges)
def _work(part):
    import array
    return array.array('H', _enc.encode(part)).tobytes()


def parts_of(text, n):
    # Cut inside "\n\n" (after the first newline): the regex then chunks each
    # part exactly as it would chunk the whole text.
    step = max(1, len(text) // n)
    cuts, pos = [0], 0
    while True:
        j = text.find('\n\n', pos + step)
        if j < 0:
            break
        cuts.append(j + 1)
        pos = j + 1
    cuts.append(len(text))
    return [text[cuts[i]:cuts[i + 1]] for i in range(len(cuts) - 1)]


def encode_file(name, merges, out):
    text = Path(os.path.join(D, name)).read_text(encoding='utf-8')
    parts = parts_of(text, 400)
    t0 = time.time()
    with Pool(os.cpu_count(), initializer=_init, initargs=(merges,)) as pool, open(os.path.join(D, out), 'wb') as f:
        n = 0
        for b in pool.imap(_work, parts, chunksize=1):
            f.write(b); n += len(b) // 2
    print(f'{name}: {n:,} tokens, {len(text) / n:.2f} chars/token, {time.time() - t0:.0f}s', flush=True)


if __name__ == '__main__':
    if sys.argv[1:] != ['encode']:
        with open(os.path.join(D, 'corpus.txt'), encoding='utf-8') as f:
            sample = f.read(SAMPLE)
        merges = learn(sample, VOCAB - 256)
        Path(os.path.join(D, 'tokenizer.json')).write_text(json.dumps({'version': 1, 'merges': merges}, separators=(',', ':')))
        print(f'learned {len(merges)} merges')
    merges = json.loads(Path(os.path.join(D, 'tokenizer.json')).read_text())['merges']
    encode_file('val.txt', merges, 'val.bin')
    encode_file('corpus.txt', merges, 'tokens.bin')
