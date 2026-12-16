# Swornet v1.0 (about 100M parameters)

A new model, trained from scratch: it is not a fine-tune of v0.3, and it uses a new tokenizer.

| | v0.3 | v1.0 |
| --- | --- | --- |
| Parameters | ~10M | 97,536,768 |
| Shape | 7 layers × 320, ctx 512 | 12 layers × 768, 12 heads, SwiGLU 2048, ctx 512 |
| Vocabulary | 4,096 | 16,384 (byte-level BPE, same split rule) |
| Release size (int8) | ~10 MB | ~98 MB, 1,496 pieces of 64 KB |

## Data

- FineWeb-Edu `sample/10BT`, 6 parquet shards (ODC-By 1.0). `fineweb.py` writes `data/v4/fineweb-NN.txt` and `fineweb.json` with the shard sha256s.
- The v0.2 corpus (public-domain books, Simple English Wikipedia, TinyStories, oasst1, Dolly 15k).
- Instruction pairs: `instruct.py` takes the first user turn and first reply from smoltalk (`smol-magpie-ultra`, `everyday-conversations`) and the best-ranked English replies from oasst2, all Apache 2.0. It drops code, tables, markup, long answers and any reply that talks about being an AI assistant or names another model. 34,205 pairs, 6.34M tokens.
- Crypto: the v0.3 topics and Wikipedia articles (`data/v3`), plus scam, wrong-address and support-impersonation answers.

## Steps (one H100)

1. `pod.sh`: fetch FineWeb, rebuild the v2 corpus, learn the tokenizer and encode everything (`bpe4.py`). 5.15B training tokens.
2. Pretrain: `train/v2/train.py --cfg` with the v1.0 shape, 34,000 steps of 128 × 2 × 512 tokens, about 2.4 hours. Val loss 1.681 on the v2 validation text (0.440 nats per character; v0.3: 0.487).
3. Fine-tune: `sft.sh` builds the mix with `train/v3/build.py` (`BASE_DIR=data/v4`), appends the instruction pairs twice and trains 3,000 steps from the pretrain checkpoint. Released mix ("E"): QA ×16, Wikipedia ×3, 40M replay tokens. Val loss 1.733, crypto val loss 0.211.
4. `node train/v4/pack.js` writes `dist/models/1.0.0`; `SET_LATEST=1` makes it the release the site loads.

Several fine-tune mixes (A–E) were tried. Repeating the crypto Q&A about 50 times overfit badly, so the released mix repeats it 16 times and adds general instruction data.

## Results

`eval/v4-fair.json`: 40 questions written for the test with keyword checks, temperature 0.3.

| | crypto (20) | general (20) | total |
| --- | --- | --- | --- |
| v0.3 | 14 | 6 | 20 |
| v1.0 | 17 | 13 | 30 |

Some crypto questions overlap the extra crypto answers added in step 3, so the crypto column flatters v1.0. The general column is the fair comparison. On the older `heldout2` crypto set v1.0 scores about the same as v0.3 (9 of 15).

## Running it

The browser engine dequantizes to float32: about 390 MB of memory, about 8 tokens a second on a laptop. On the server, paid API and Arena generation run in a worker thread (`tools/seed-runner.js`) so a long answer does not block other requests.

Not archived on chain yet. Archiving costs about 0.08 ETH at 0.02 gwei.
