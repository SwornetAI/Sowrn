# Fetch FineWeb-Edu shards and write them as plain text for the v4 corpus.
# FineWeb-Edu (HuggingFaceFW/fineweb-edu, sample/10BT) is released under
# ODC-By 1.0: web pages that a classifier rated as educational.
#
# Output: data/v4/fineweb-NN.txt (one per shard, documents separated by a
#         blank line), data/v4/val-web.txt (held-out documents from the last
#         shard, never trained on), data/v4/fineweb.json (shards, sha256 of
#         each, counts, licence).
# Env: SHARDS (default 6), VAL_DOCS (default 3000).
import hashlib, json, os, re, urllib.request
from multiprocessing import Pool
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', '..', 'data', 'v4')
RAW = os.path.join(OUT, 'raw')
REPO = 'HuggingFaceFW/fineweb-edu'
PREFIX = 'sample/10BT'
SHARDS = int(os.environ.get('SHARDS', 6))
VAL_DOCS = int(os.environ.get('VAL_DOCS', 3000))
NL = re.compile(r'\n{3,}')


def clean(t):
    t = t.replace('\r\n', '\n').replace('\r', '\n')
    t = '\n'.join(line.rstrip() for line in t.split('\n'))
    return NL.sub('\n\n', t).strip()


def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()


def shard(job):
    n, path, last = job
    import pyarrow.parquet as pq
    local = os.path.join(RAW, os.path.basename(path))
    if not os.path.exists(local):
        urllib.request.urlretrieve(f'https://huggingface.co/datasets/{REPO}/resolve/main/{path}', local + '.part')
        os.replace(local + '.part', local)
    docs = chars = held = 0
    out_path = os.path.join(OUT, f'fineweb-{n:02d}.txt')
    with open(out_path, 'w', encoding='utf-8') as out, \
         open(os.path.join(OUT, 'val-web.txt') if last else os.devnull, 'w', encoding='utf-8') as val:
        for batch in pq.ParquetFile(local).iter_batches(columns=['text'], batch_size=4096):
            for t in batch.column(0).to_pylist():
                t = clean(t or '')
                if len(t) < 200:
                    continue
                if last and held < VAL_DOCS:
                    val.write(t + '\n\n'); held += 1
                    continue
                out.write(t + '\n\n')
                docs += 1; chars += len(t)
    print(f'{path}: {docs:,} docs, {chars / 1e9:.2f} G chars', flush=True)
    return {'file': path, 'sha256': sha(local), 'documents': docs, 'chars': chars}


def main():
    os.makedirs(RAW, exist_ok=True)
    tree = json.load(urllib.request.urlopen(f'https://huggingface.co/api/datasets/{REPO}/tree/main/{PREFIX}'))
    files = sorted(e['path'] for e in tree if e['path'].endswith('.parquet'))[:SHARDS]
    jobs = [(n, p, n == len(files) - 1) for n, p in enumerate(files)]
    with Pool(len(jobs)) as pool:
        shards = pool.map(shard, jobs)
    Path(os.path.join(OUT, 'fineweb.json')).write_text(json.dumps({'dataset': REPO, 'subset': PREFIX, 'licence': 'ODC-By 1.0 (HuggingFaceFW/fineweb-edu)',
               'shards': shards, 'documents': sum(s['documents'] for s in shards),
               'chars': sum(s['chars'] for s in shards), 'valDocuments': VAL_DOCS}, indent=1))


if __name__ == '__main__':
    main()
