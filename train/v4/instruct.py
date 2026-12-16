# General question/answer data for the v4 tuning stage, so the model learns to
# answer the question it is asked instead of reaching for the nearest crypto
# answer it memorized.
#
# Sources (all Apache-2.0):
#   HuggingFaceTB/smoltalk, subsets smol-magpie-ultra and everyday-conversations
#     (synthetic chats made for small models; first user turn, first reply)
#   OpenAssistant/oasst2 (English first turns, best-ranked reply)
# Kept: short, plain answers that fit Swornet's reply length. Code, tables and
# long answers are dropped; paragraph breaks inside an answer become single
# newlines, because a blank line ends a reply.
#
# Output: data/v4/instruct.txt, data/v4/instruct.bin (v4 tokenizer),
#         data/v4/instruct.json (sources, licences, sha256, counts).
# Env: MAX_ANSWER (500 chars), MAX_QUESTION (400 chars).
import gzip, hashlib, json, os, re, sys, urllib.request
from multiprocessing import Pool

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, '..', '..')
sys.path.insert(0, os.path.join(ROOT, 'train', 'v2'))
from bpe import parts_of, _init, _work  # noqa: E402
from pathlib import Path

V4 = os.path.join(ROOT, 'data', 'v4')
RAW = os.path.join(V4, 'raw-instruct')
MAX_A = int(os.environ.get('MAX_ANSWER', 500))
MAX_Q = int(os.environ.get('MAX_QUESTION', 400))
HF = 'https://huggingface.co'
SMOL = ['smol-magpie-ultra', 'everyday-conversations']
OASST2 = 'OpenAssistant/oasst2/resolve/main/2023-11-05_oasst2_ready.trees.jsonl.gz'
NL = re.compile(r'\n{2,}')
BAD = re.compile(r'```|\|\s*-{3}|<[a-z]+>|\\\(|\\\[|\$\$')
# Other assistants' self-descriptions would make Swornet claim to be them.
PERSONA = re.compile(r"\b(as an ai|i'm an ai|i am an ai|ai assistant|language model|i'm an assistant|i am an assistant|openai|chatgpt|llama|smollm|hugging ?face|my training data|my knowledge cutoff)\b", re.I)


def fetch(url, path):
    if not os.path.exists(path):
        urllib.request.urlretrieve(url, path + '.part')
        os.replace(path + '.part', path)
    return path


def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()


def pair(q, a):
    q = ' '.join((q or '').split())
    a = (a or '').replace('\r', '').replace('**', '').strip()
    if not q or not a or len(q) > MAX_Q or len(a) > MAX_A or len(a) < 20 or BAD.search(a) or PERSONA.search(a):
        return None
    a = NL.sub('\n', a)
    return f'Question: {q}\nAnswer: {a}'


def smoltalk():
    out, files = {}, []
    for sub in SMOL:
        tree = json.load(urllib.request.urlopen(f'{HF}/api/datasets/HuggingFaceTB/smoltalk/tree/main/data/{sub}'))
        docs = []
        for e in sorted(x['path'] for x in tree if x['path'].endswith('.parquet') and '/train' in x['path']):
            local = fetch(f'{HF}/datasets/HuggingFaceTB/smoltalk/resolve/main/{e}', os.path.join(RAW, e.replace('/', '_')))
            files.append({'file': e, 'sha256': sha(local)})
            import pyarrow.parquet as pq
            for row in pq.read_table(local, columns=['messages']).column(0).to_pylist():
                user = next((m['content'] for m in row if m['role'] == 'user'), None)
                reply = None
                for i, m in enumerate(row):
                    if m['role'] == 'user':
                        reply = row[i + 1]['content'] if i + 1 < len(row) and row[i + 1]['role'] == 'assistant' else None
                        break
                d = pair(user, reply)
                if d:
                    docs.append(d)
        out[sub] = docs
    return out, files


def oasst2():
    local = fetch(f'{HF}/datasets/{OASST2}', os.path.join(RAW, 'oasst2.trees.jsonl.gz'))
    docs = []
    with gzip.open(local, 'rt', encoding='utf-8') as f:
        for line in f:
            p = (json.loads(line).get('prompt') or {})
            if p.get('lang') != 'en' or not p.get('replies'):
                continue
            best = sorted(p['replies'], key=lambda r: (r.get('rank') is None, r.get('rank') or 0))[0]
            d = pair(p['text'], best['text'])
            if d:
                docs.append(d)
    return docs, {'file': OASST2, 'sha256': sha(local)}


def main():
    os.makedirs(RAW, exist_ok=True)
    smol, smol_files = smoltalk()
    oa, oa_file = oasst2()
    groups = {**smol, 'oasst2': oa}
    text = '\n\n'.join(d for docs in groups.values() for d in docs) + '\n\n'
    with open(os.path.join(V4, 'instruct.txt'), 'w', encoding='utf-8') as f:
        f.write(text)
    merges = json.loads(Path(os.path.join(V4, 'tokenizer.json')).read_text())['merges']
    n = 0
    with Pool(os.cpu_count(), initializer=_init, initargs=(merges,)) as pool, open(os.path.join(V4, 'instruct.bin'), 'wb') as f:
        for b in pool.imap(_work, parts_of(text, 512), chunksize=1):
            f.write(b); n += len(b) // 2
    Path(os.path.join(V4, 'instruct.json')).write_text(json.dumps({
        'counts': {k: len(v) for k, v in groups.items()}, 'tokens': n,
        'maxAnswerChars': MAX_A, 'maxQuestionChars': MAX_Q,
        'sources': {
            'smoltalk': {'dataset': 'HuggingFaceTB/smoltalk', 'subsets': SMOL, 'files': smol_files, 'licence': 'Apache-2.0 (HuggingFaceTB/smoltalk)'},
            'oasst2': {'dataset': 'OpenAssistant/oasst2', **oa_file, 'licence': 'Apache-2.0 (OpenAssistant/oasst2)'},
        },
        'sha256': hashlib.sha256(text.encode('utf-8')).hexdigest(),
    }, indent=1))
    print({k: len(v) for k, v in groups.items()}, 'tokens', n, flush=True)


if __name__ == '__main__':
    main()
