# Build the v0.3 fine-tuning data: crypto knowledge on top of v0.2.
#
# Mix (by tokens): the crypto Q&A set (data/v3/crypto-qa.json, CC0), English
# Wikipedia articles on crypto (data/v3/raw/wiki.jsonl, CC BY-SA 4.0), and a
# replay slice of v0.2's own training tokens so the model keeps its English.
# Uses v0.2's tokenizer unchanged, so engine/model.js and the site need no change.
#
# Output: data/v3/tokens.bin, data/v3/val-crypto.bin, data/v3/sources.json
# Usage:  py -3 train/v3/build.py

import hashlib, json, os, random, re, sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, '..', '..')
sys.path.insert(0, os.path.join(ROOT, 'train', 'v2'))
from bpe import Enc  # noqa: E402
from pathlib import Path

V2 = os.path.join(ROOT, 'data', 'v2')
V3 = os.path.join(ROOT, 'data', 'v3')
# v4 reuses this mix with its own tokenizer and replay text; inputs stay in data/v3.
BASE = os.environ.get('BASE_DIR', V2)  # tokenizer.json and tokens.bin to replay
OUT = os.environ.get('OUT_DIR', V3)
PARENT = os.environ.get('PARENT_VERSION', '0.2.0')
QA_REPEAT = int(os.environ.get('QA_REPEAT', 24))
WIKI_REPEAT = int(os.environ.get('WIKI_REPEAT', 3))
REPLAY_TOKENS = int(os.environ.get('REPLAY_TOKENS', 24_000_000))
random.seed(42)

enc = Enc(json.loads(Path(os.path.join(BASE, 'tokenizer.json')).read_text())['merges'])


def qa(q, a):
    return f'Question: {q.strip()}\nAnswer: {a.strip()}'


def variants(q):
    """How people really type a question: as written, lower case, without the mark."""
    out = {q, q[0].lower() + q[1:], q.rstrip('?.').strip()}
    return sorted(out)


WHAT = re.compile(r'^What is (an? |the )?([A-Za-z0-9$][^?]*)\?$')
TEMPLATES = ['Can you explain what {a}{x} is?', 'What does {a}{x} mean?', "What's {a}{x}?", 'Define {x}.',
             'Tell me about {x}.', 'Explain {a}{x} in simple words.', '{x}?', 'what is {x}']


def paraphrases(topic):
    """Other ways to ask a short 'What is X?' question, made once per topic."""
    for q in topic['q']:
        m = WHAT.match(q)
        if not m or len(m.group(2).split()) > 4 or re.search(r'\b(of|between|price|in)\b', m.group(2)):
            continue
        a, x = m.group(1) or '', m.group(2)
        have = {v.lower().rstrip('?.') for v in topic['q']}
        return [t.format(a=a, x=x) for t in TEMPLATES if t.format(a=a, x=x).lower().rstrip('?.') not in have]
    return []


# 1. Q&A: the crypto set and the round 2 extras (missed topics, general basics).
#    Every way of asking, plus generated rewordings, is paired with every answer.
data = json.loads(Path(os.path.join(V3, 'crypto-qa.json')).read_text(encoding='utf-8'))
extra = json.loads(Path(os.path.join(V3, 'extra-qa.json')).read_text(encoding='utf-8'))
topics = data['topics'] + extra['topics']
pairs, n_para = [], 0
for t in topics:
    asks = [v for q in t['q'] for v in variants(q)]
    more = paraphrases(t)
    n_para += len(more)
    for q in asks + more:
        for a in t['a']:
            pairs.append(qa(q, a))
pairs = list(dict.fromkeys(pairs))
print('qa pairs', len(pairs), 'topics', len(topics), 'generated rewordings', n_para)

# 2. Wikipedia: articles cut into groups of paragraphs, like v0.2's book data.
wiki_docs, wiki_meta = [], []
with open(os.path.join(V3, 'raw', 'wiki.jsonl'), encoding='utf-8') as src:
    for line in src:
        o = json.loads(line)
        paras = [p.strip() for p in o['text'].split('\n\n') if len(p.strip()) > 40]
        for i in range(0, len(paras), 6):
            wiki_docs.append('\n\n'.join(paras[i:i + 6]))
        wiki_meta.append({'title': o['title'], 'url': o['url'], 'revid': o['revid'], 'chars': o['chars']})
print('wiki articles', len(wiki_meta), 'docs', len(wiki_docs))

# 3. Encode each distinct document once (with its blank-line separator), then
#    repeat and shuffle at the token level.
coded = {}
for d in set(pairs) | set(wiki_docs):
    # Encode with a following letter and drop it, so the blank line splits into
    # the same pieces as in a joined corpus (v0.2 learned to stop on those).
    coded[d] = np.array(enc.encode(d + '\n\nQ')[:-1], dtype='<u2')
docs = pairs * QA_REPEAT + wiki_docs * WIKI_REPEAT
random.shuffle(docs)
crypto = np.concatenate([coded[d] for d in docs])
print('crypto tokens', len(crypto))

# 4. Replay: random 4096-token windows of v0.2's training tokens.
old = np.memmap(os.path.join(BASE, 'tokens.bin'), dtype='<u2', mode='r')
W = 4096
starts = sorted(random.sample(range(0, len(old) - W, W), REPLAY_TOKENS // W))
replay = np.concatenate([np.asarray(old[s:s + W]) for s in starts])
print('replay tokens', len(replay))

# Interleave crypto and replay in 4096-token blocks so every batch sees both.
blocks = [crypto[i:i + W] for i in range(0, len(crypto), W)] + [replay[i:i + W] for i in range(0, len(replay), W)]
random.shuffle(blocks)
tokens = np.concatenate(blocks).astype('<u2')
os.makedirs(OUT, exist_ok=True)
tokens.tofile(os.path.join(OUT, 'tokens.bin'))

# Crypto validation: one answer per topic, first way of asking, never repeated.
val_text = '\n\n'.join(qa(t['q'][0], t['a'][0]) for t in topics) + '\n\n'
np.array(enc.encode(val_text), dtype='<u2').tofile(os.path.join(OUT, 'val-crypto.bin'))

sha = lambda p: hashlib.sha256(Path(p).read_bytes()).hexdigest()
Path(os.path.join(OUT, 'sources.json')).write_text(json.dumps({
    'tokens': len(tokens), 'tokensSha256': sha(os.path.join(OUT, 'tokens.bin')),
    'parent': {'version': PARENT, 'tokensSha256': sha(os.path.join(BASE, 'tokens.bin'))},
    'mix': {'qaPairs': len(pairs), 'rewordings': n_para, 'qaRepeat': QA_REPEAT, 'wikiDocs': len(wiki_docs), 'wikiRepeat': WIKI_REPEAT,
            'cryptoTokens': int(len(crypto)), 'replayTokens': int(len(replay))},
    'sources': {
        'crypto-qa': {'file': 'data/v3/crypto-qa.json', 'sha256': sha(os.path.join(V3, 'crypto-qa.json')), 'licence': data['licence']},
        'extra-qa': {'file': 'data/v3/extra-qa.json', 'sha256': sha(os.path.join(V3, 'extra-qa.json')), 'licence': extra['licence']},
        'wikipedia': {'licence': 'CC BY-SA 4.0 (English Wikipedia, plain-text extracts)', 'articles': wiki_meta},
        'replay': {'licence': 'as recorded in data/v2/sources.json'},
    },
}, indent=1))
print('total tokens', len(tokens))
