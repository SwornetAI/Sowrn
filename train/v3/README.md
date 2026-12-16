# v0.3: crypto fine-tune of v0.2

v0.2 knew almost nothing about crypto (0 of 25 test questions answered correctly, see `eval/baseline-0.2.0.txt`).
v0.3 continues training v0.2's final weights on crypto data, with the same architecture and tokenizer.

1. `node train/v3/fetch_wiki.mjs` fetches English Wikipedia articles on crypto (CC BY-SA 4.0) into `data/v3/raw/wiki.jsonl`.
2. `data/v3/crypto-qa.json` and `data/v3/extra-qa.json` are hand-written question and answer sets (CC0): wallets, keys, scams,
   chains, tokens, Robinhood Chain, Swornet itself, and short general basics. Answers refuse price predictions and never ask
   for a seed phrase. `build.py` adds rewordings of short "What is X?" questions ("What does X mean?", "Define X.", ...).
3. `py -3 train/v3/build.py` writes `data/v3/tokens.bin`: the Q&A set repeated, the Wikipedia text, and a replay slice
   of v0.2's own training tokens so general English is kept. Sources and hashes go to `data/v3/sources.json`.
4. On one GPU: `python train/v2/train.py --data data/v3 --out run3 --init params-13600.bin --lr 3e-4 --steps 2500 --val val.bin,val-crypto.bin`.
   `val` is v0.2's general validation set (it should stay near 1.65), `val_val-crypto` is one answer per crypto topic.
5. `node eval/ask.mjs 0.3.0` and `node eval/ask.mjs 0.3.0 eval/crypto-heldout.json` compare answers with v0.2.
   The held-out questions are worded differently from anything in the training set.

Released as 0.3.0 on 2026-12-16 (model id 9ab80d29…, step 2500, general val 1.69, crypto val 0.17).
Results: `eval/crypto-questions.json` 25/25 (v0.2: 0/25); `eval/crypto-heldout2.json`, worded unlike the training set, 9/15 (v0.2: 0/15).
