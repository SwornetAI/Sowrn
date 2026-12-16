# Changelog

Each release is a model version; its full description is in [docs/models.md](docs/models.md).

## 1.0.0 (2026-12-16)

- New model trained from scratch: 97.5M parameters, 16,384-token vocabulary, 5.15B pretraining tokens, then a fine-tune on crypto Q&A and about 34,000 openly licensed instruction pairs. 1,496 pieces, about 98 MB.
- Server-side generation (paid API, Arena) runs in a worker thread with a short queue and a time limit.
- Chain archive: a manifest or tokenizer over SeedArchive's 128 KiB piece limit is published gzipped. Readers inflate only pieces sent by the registry's publisher, capped at 4 MiB, and check the sha256 of the result.
- Security fixes: the chain reader no longer throws on malformed publish calldata (found by property tests); the client address is taken from the last trusted proxy hop; holder passes re-check the nullifier owner; the loader refuses unsafe paths; workers accept messages only from their own origin.
- Holder contracts (deployed on 17 December 2026 with $SOWRN): proposal ids bind the metadata, round settings are checked against the lock's root duration, fee-on-transfer tokens are refused, stealth payouts announce the amount received.
- Grow credits points when a step is applied, not when it is accepted.
- Dependencies: zod override for GHSA-mrhx-c7xc-m3w5; pod packages pinned by hash, pyarrow 25.0.1.

## 0.3.0

v0.2 trained further on crypto Q&A and Wikipedia; same size and tokenizer. Archived on Robinhood Chain in 157 pieces (registry #2). Adds `web/verify.mjs`, a dependency-free verifier that rebuilds any registered release from chain alone.

## 0.2.0

About 10M parameters, trained from scratch on a GPU on openly licensed text. The manifest records data hashes, code and the final checkpoint hash.

## 0.1.0

About one million parameters, trained only on public-domain books. Training is bit-exact: step N gives the same weights on any machine.
