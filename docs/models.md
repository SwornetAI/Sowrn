# Models and training

Every release is listed in `dist/models/index.json`. Old releases stay, so old receipts keep replaying against the version that wrote them.

## v0.1 (deterministic, trained on CPU)

About one million parameters, trained only on public-domain books (`data/corpus-sources.json`). Its training is bit-exact: step N gives the same weights on any machine with any number of threads.

## v0.2 (trained on a GPU)

v0.2 is about 10M parameters (dim 320, 7 layers, 5 heads, ffn 864, context 512, 4096-token BPE), trained from scratch with PyTorch. It is not bit-exact replayable like v0.1; its manifest records the data hashes, the code and the final checkpoint hash instead (`training.contract: seed-train-gpu/1`).

1. `py -3 train/v2/build_corpus.py` builds `data/v2/corpus.txt` from openly licensed sources in `data/v2/raw/` (Project Gutenberg books, TinyStories, Simple English Wikipedia, OpenAssistant oasst1, Dolly 15k). Licences and sha256s go to `data/v2/sources.json`. Q&A pairs are written as `Question: …\nAnswer: …`.
2. `py -3 train/v2/bpe.py` learns the merges with the same rule as `engine/tokenizer.js` and writes `tokens.bin` and `val.bin`. `node train/v2/tokcheck.mjs` checks the JS tokenizer gives the same ids.
3. `train/v2/parity.py` + `node train/v2/parity.mjs DIR` check that `engine/model.js` and the PyTorch model give the same logits (worst difference 1e-5).
4. `python train/v2/train.py --data data/v2 --out run --steps 13600` on one GPU (H100: about 17 minutes, val loss 1.65). `train/v2/pod-data.sh` rebuilds the same data on the GPU machine, so only the tokenizer needs uploading.
5. `node train/v2/pack.js` writes `dist/models/0.2.0`. `SET_LATEST=1` also makes it the release the site loads. Until v0.2 is archived on chain, the site loads it from this server and says so in the status line; older releases stay in the index so their receipts keep replaying.

The manifest's `prompting.question` template (`Question: {text}\nAnswer:`) is used by `engine/prompt.js`: text that reads like a question is wrapped in it, and the answer stops at the first blank line. The stop string is saved in the receipt settings, so replays stop at the same token.

## v0.3 (crypto fine-tune)

v0.2 trained further on crypto Q&A and Wikipedia; same size and tokenizer. Archived on Robinhood Chain on 2026-12-16 in 157 pieces (registry #2, register tx `0x23350611…c0e4c1`, 0.0082 ETH) with v0.2 as parent. `web/verify.mjs` (served at `/web/verify.mjs`) rebuilds any registered release from chain alone: no dependencies, never contacts swornet.com, `--rpc` for your own node. Robinhood Chain is an Arbitrum Orbit chain, so `block.number` in SeedRegistry is the L1 block; the verifier scans PiecePublished logs over the whole chain instead. Steps and results: `train/v3/README.md`.

## v1.0 (about 100M parameters)

A new model trained from scratch: 97.5M parameters, a 16,384-token vocabulary, 5.15B pretraining tokens (FineWeb-Edu plus the v2 corpus), then a fine-tune on the crypto Q&A and about 34,000 openly licensed instruction pairs. The release is about 98 MB in 1,496 pieces. Its manifest (186 KB) and tokenizer (171 KB) are over SeedArchive's 128 KiB piece limit, so they go on chain gzipped (about 65 KB each); the site's chain reader and `web/verify.mjs` inflate only pieces the registry's publisher sent, capped at 4 MiB, and check the sha256 of the result. It is not archived on chain yet, so the site loads it from this server and says so. Server-side generation (paid API, Arena) runs in a worker thread, `tools/seed-runner.js`, with a short queue and a time limit. Steps and results: `train/v4/README.md`.

## The arithmetic contract

Only `+ - * /` and `sqrt` are used on floats, because IEEE-754 rounds them exactly. `exp`, `sin`, `cos` and `ln` are built from those (`engine/math.js`). Dot products use four running sums combined as `(s0 + s1) + (s2 + s3)`. Values are stored as float32. Sampling uses mulberry32 and breaks ties on token id. Any change to these rules is a new contract version.

## The training contract

Each sequence's gradient is computed alone into its own slot; slots are summed in slot order; AdamW updates in index order; batch offsets come from a pure function of the step. Checkpoints record the sha256 of the weights, so anyone can re-run steps and compare hashes.
