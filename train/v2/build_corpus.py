# Build the Seed v0.2 training corpus from openly licensed sources.
#
# Output: data/v2/corpus.txt (documents separated by a blank line),
#         data/v2/val.txt (held-out documents), data/v2/sources.json.
# Question/answer data is written as "Question: ...\nAnswer: ...", which is
# the format the site uses when someone types a question.
#
# Usage: py -3 train/v2/build_corpus.py

import gzip, json, random, re, hashlib, os
from pathlib import Path

ROOT = os.path.join(os.path.dirname(__file__), '..', '..')
RAW = os.path.join(ROOT, 'data', 'v2', 'raw')
OUT = os.path.join(ROOT, 'data', 'v2')
random.seed(42)

WS = re.compile(r'[^\S\n]+')            # any whitespace except newline -> one space
ZW = re.compile('[​‌‍⁠﻿­]')
NL = re.compile(r'\n{3,}')

def clean(t):
    t = t.replace('\r\n', '\n').replace('\r', '\n')
    t = ZW.sub('', t)
    t = WS.sub(' ', t)
    t = '\n'.join(line.strip() for line in t.split('\n'))
    return NL.sub('\n\n', t).strip()

def qa(q, a):
    q, a = clean(q), clean(a)
    if not q or not a or len(a) > 1500:
        return None
    return f'Question: {q}\nAnswer: {a}'

docs = {}

# 1. Seed v0.1's public-domain canon (Project Gutenberg), split into paragraphs groups.
canon = clean(Path(os.path.join(ROOT, 'data', 'corpus.txt')).read_text(encoding='utf-8'))
paras = [p for p in canon.split('\n\n') if len(p) > 40]
docs['gutenberg'] = ['\n\n'.join(paras[i:i + 8]) for i in range(0, len(paras), 8)]

# 2. TinyStories (CDLA-Sharing-1.0). The download is a prefix; drop the last, cut-off story.
ts = Path(os.path.join(RAW, 'tinystories.txt')).read_text(encoding='utf-8', errors='ignore')
stories = [clean(s) for s in ts.split('<|endoftext|>')][:-1]
docs['tinystories'] = [s for s in stories if len(s) > 80]

# 3. Simple English Wikipedia (CC BY-SA 4.0).
import pyarrow.parquet as pq
wiki = pq.read_table(os.path.join(RAW, 'simplewiki.parquet'), columns=['title', 'text']).to_pylist()
docs['simplewiki'] = [clean(f"{r['title']}\n{r['text']}") for r in wiki if len(r['text']) > 200]

# 4. OpenAssistant oasst1 (Apache-2.0): English first turns, best-ranked reply.
oa = []
with gzip.open(os.path.join(RAW, 'oasst1.trees.jsonl.gz'), 'rt', encoding='utf-8') as f:
    for line in f:
        tree = json.loads(line)
        p = tree.get('prompt') or {}
        if p.get('lang') != 'en' or not p.get('replies'):
            continue
        best = sorted(p['replies'], key=lambda r: (r.get('rank') is None, r.get('rank') or 0))[0]
        d = qa(p['text'], best['text'])
        if d: oa.append(d)
docs['oasst1'] = oa

# 5. Databricks Dolly 15k (CC BY-SA 3.0): items without a reading passage.
dl = []
with open(os.path.join(RAW, 'dolly.jsonl'), encoding='utf-8') as src:
    for line in src:
        r = json.loads(line)
        if r.get('context'):
            continue
        d = qa(r['instruction'], r['response'])
        if d: dl.append(d)
docs['dolly'] = dl

# Repeat the small sources so they matter next to TinyStories.
REPEAT = {'gutenberg': 3, 'tinystories': 1, 'simplewiki': 1, 'oasst1': 4, 'dolly': 4}
LICENCE = {
    'gutenberg': 'Public domain in the United States (Project Gutenberg)',
    'tinystories': 'CDLA-Sharing-1.0 (roneneldan/TinyStories)',
    'simplewiki': 'CC BY-SA 4.0 (Simple English Wikipedia, wikimedia/wikipedia 20231101.simple)',
    'oasst1': 'Apache-2.0 (OpenAssistant/oasst1)',
    'dolly': 'CC BY-SA 3.0 (databricks/databricks-dolly-15k)',
}

train, val, stats = [], [], {}
for name, ds in docs.items():
    ds = list(ds)
    random.shuffle(ds)
    n_val = max(20, len(ds) // 200)
    val += ds[:n_val]
    rest = ds[n_val:]
    train += rest * REPEAT[name]
    stats[name] = {'documents': len(ds), 'chars': sum(map(len, ds)), 'repeat': REPEAT[name], 'licence': LICENCE[name]}
    print(f'{name:12s} {len(ds):>8d} docs {stats[name]["chars"] / 1e6:8.1f} M chars x{REPEAT[name]}', flush=True)

random.shuffle(train)
corpus = '\n\n'.join(train) + '\n'
valtxt = '\n\n'.join(val) + '\n'
with open(os.path.join(OUT, 'corpus.txt'), 'w', encoding='utf-8', newline='\n') as f: f.write(corpus)
with open(os.path.join(OUT, 'val.txt'), 'w', encoding='utf-8', newline='\n') as f: f.write(valtxt)
sha = hashlib.sha256(corpus.encode('utf-8')).hexdigest()
Path(os.path.join(OUT, 'sources.json')).write_text(json.dumps({'sha256': sha, 'valSha256': hashlib.sha256(valtxt.encode('utf-8')).hexdigest(), 'sources': stats}, indent=1))
print(f'corpus {len(corpus) / 1e6:.1f} M chars, val {len(valtxt) / 1e6:.1f} M chars, sha256 {sha}')
