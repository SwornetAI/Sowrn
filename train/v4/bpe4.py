# Learn the v4 tokenizer (16,384 tokens) and encode the v4 corpus with it.
# Same byte-level BPE and split rule as v2 (train/v2/bpe.py), so the browser
# tokenizer (engine/tokenizer.js) runs it unchanged; only the merge list grows.
#
# Input:  data/v4/fineweb-NN.txt, data/v4/val-web.txt (train/v4/fineweb.py),
#         data/v2/corpus.txt, data/v2/val.txt (train/v2/build_corpus.py),
#         data/v3/crypto-qa.json, data/v3/extra-qa.json.
# Output: data/v4/tokenizer.json, tokens.bin, val.bin, val-web.bin, tokens.json
# Env: VOCAB (16384), WEB_SAMPLE_MB (110), V2_SAMPLE_MB (40). `encode` skips learning.
import glob, hashlib, json, os, sys, time
from multiprocessing import Pool

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, '..', '..')
sys.path.insert(0, os.path.join(ROOT, 'train', 'v2'))
from bpe import learn, parts_of, _init, _work  # noqa: E402
from pathlib import Path

V2 = os.path.join(ROOT, 'data', 'v2')
V3 = os.path.join(ROOT, 'data', 'v3')
V4 = os.path.join(ROOT, 'data', 'v4')
VOCAB = int(os.environ.get('VOCAB', 16384))
WEB_MB = int(os.environ.get('WEB_SAMPLE_MB', 110))
V2_MB = int(os.environ.get('V2_SAMPLE_MB', 40))
BLOCK = 256_000_000  # characters per streamed block


def qa_text():
    out = []
    for name in ('crypto-qa.json', 'extra-qa.json'):
        for t in json.loads(Path(os.path.join(V3, name)).read_text(encoding='utf-8'))['topics']:
            for q in t['q']:
                for a in t['a']:
                    out.append(f'Question: {q}\nAnswer: {a}')
    return '\n\n'.join(out)


def sample():
    with open(os.path.join(V4, 'fineweb-00.txt'), encoding='utf-8') as f:
        web = f.read(WEB_MB * 1_000_000)
    size = os.path.getsize(os.path.join(V2, 'corpus.txt'))
    with open(os.path.join(V2, 'corpus.txt'), encoding='utf-8', errors='ignore') as f:
        # Three slices across v2's corpus: books, stories and Wikipedia sit in different places.
        parts = []
        for k in range(3):
            f.seek(int(size * (k + 0.5) / 3.5))
            f.readline()
            parts.append(f.read(V2_MB * 1_000_000 // 3))
    return web + '\n\n' + '\n\n'.join(parts) + '\n\n' + qa_text()


def blocks(path):
    """Yield the file in big pieces cut after the first newline of a blank line."""
    with open(path, encoding='utf-8') as f:
        rest = ''
        while True:
            chunk = f.read(BLOCK)
            if not chunk:
                break
            text = rest + chunk
            j = text.rfind('\n\n')
            if j < 0:
                rest = text
                continue
            yield text[:j + 1]
            rest = text[j + 1:]
        if rest:
            yield rest


def encode(paths, out, pool):
    t0, n, chars = time.time(), 0, 0
    with open(out, 'wb') as f:
        for path in paths:
            for block in blocks(path):
                chars += len(block)
                for b in pool.imap(_work, parts_of(block, 256), chunksize=1):
                    f.write(b); n += len(b) // 2
            print(f'  {os.path.basename(path)} done: {n:,} tokens, {chars / max(n, 1):.2f} chars/token, {time.time() - t0:.0f}s', flush=True)
    return n


def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()


def main():
    tok = os.path.join(V4, 'tokenizer.json')
    if sys.argv[1:] != ['encode']:
        t0 = time.time()
        merges = learn(sample(), VOCAB - 256)
        Path(tok).write_text(json.dumps({'version': 1, 'merges': merges}, separators=(',', ':')))
        print(f'learned {len(merges)} merges in {time.time() - t0:.0f}s', flush=True)
    merges = json.loads(Path(tok).read_text())['merges']
    with Pool(os.cpu_count(), initializer=_init, initargs=(merges,)) as pool:
        counts = {
            'val.bin': encode([os.path.join(V2, 'val.txt')], os.path.join(V4, 'val.bin'), pool),
            'val-web.bin': encode([os.path.join(V4, 'val-web.txt')], os.path.join(V4, 'val-web.bin'), pool),
            'tokens.bin': encode(sorted(glob.glob(os.path.join(V4, 'fineweb-*.txt'))) + [os.path.join(V2, 'corpus.txt')], os.path.join(V4, 'tokens.bin'), pool),
        }
    Path(os.path.join(V4, 'tokens.json')).write_text(json.dumps({'vocab': VOCAB, 'tokenizerSha256': sha(tok), 'counts': counts,
               'tokensSha256': sha(os.path.join(V4, 'tokens.bin')),
               'parts': ['data/v4/fineweb-*.txt (FineWeb-Edu, ODC-By 1.0, see data/v4/fineweb.json)', 'data/v2/corpus.txt (see data/v2/sources.json)']}, indent=1))


if __name__ == '__main__':
    main()
