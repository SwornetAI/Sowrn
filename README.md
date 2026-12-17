# Swornet

[![CI](https://github.com/SwornetAI/Sowrn/actions/workflows/ci.yml/badge.svg)](https://github.com/SwornetAI/Sowrn/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/18242/badge)](https://www.bestpractices.dev/projects/18242)
[![swornet on HEY Research Lab](https://heyresearch.xyz/api/badge/swornet)](https://heyresearch.xyz/project/swornet?utm_source=badge&utm_medium=readme)

A small open language model whose weights live on Robinhood Chain and run in your browser.

- **Private.** The model runs in the browser tab. Prompts never leave the device. No accounts, analytics, cookies or third-party requests.
- **Checkable.** Inference follows a strict arithmetic contract, so the same prompt, seed and settings give the same words on every machine. Every answer comes with a receipt anyone can replay. Only a salted commitment ever needs to go on chain.
- **Raised in the open.** Weights are published in 64 KB pieces with their SHA-256 hashes, and every release is recorded in an append-only registry.

Site: [swornet.com](https://swornet.com) · X: [@swornetAI](https://x.com/swornetAI)

## Releases

| Version | Parameters | Model id (SHA-256 of the manifest) | On chain |
| --- | --- | --- | --- |
| v1.0 | 97.5M | `d370ab5ed508fb0662f92fc8bb061f62c1f68ff36ba76d6c2d22a546ca93ef55` | not yet |
| v0.3 | ~10M | `9ab80d2983b55262a36884a5fd6d87abc7b936b0cb5c7daf0e6e43033269b5c9` | yes |
| v0.2 | ~10M | `949878ea3193e07d6f2020eec544579dd93078ba5b36a55aa76c6384b8b25a00` | yes |
| v0.1 | ~1M | `99d27acd31afdc384fcd802d77724889d98b93d5fbb95e8b565791acb12bd664` | yes, and inscribed on Bitcoin in full: manifest, weights, tokenizer, plus [a page that runs it](https://ordinals.com/content/d3a1be55b3c42cd802af0c7414b45f9ba4035a2b11ee59baf2c0bf003d27a444i0) (`dist/bitcoin.json`) |

Manifests, tokenizers and weights are in `dist/models/<version>/`. How each release was trained, with data sources, licences and evaluation: [docs/models.md](docs/models.md).

## Check a release without trusting us

`web/verify.mjs` rebuilds any registered release from Robinhood Chain alone. It has no dependencies and never contacts swornet.com.

```sh
node web/verify.mjs --rpc https://your-robinhood-chain-node --out ./swornet-model
node web/verify.mjs --list
```

It reads the model id from `SeedRegistry`, collects the pieces from `SeedArchive` transactions, checks every piece against its SHA-256 and checks that the manifest hashes to the model id. Needs Node 18 or newer.

## Run it locally

```sh
npm ci
npm run serve       # http://localhost:8080
npm test            # engine, server, Arena, holder and ZK tests
npm run check       # syntax check of every script
npm run check:releases  # hashes of every release in dist/
```

The site loads the model from the chain first and falls back to the local `dist/` files, and says which one it used.

## Layout

| Path | What |
| --- | --- |
| `engine/` | Deterministic math, tokenizer, model, weight format, loader, receipts, chain reader. Shared by Node and the browser. |
| `web/` | The app: Ask, Verify, Model, Grow, Arena, privacy scan, docs. Static files, no build step, strict CSP. |
| `tools/` | The server (`serve.js`) and its parts: x402 paid API, Grow coordinator, Arena, holder layer, model worker. |
| `train/` | Training and packing for every release (`train/v2`, `train/v3`, `train/v4` for the PyTorch-trained ones). |
| `contracts/` | `SeedArchive`, `SeedRegistry`, `ReceiptAnchor`, and the holder contracts (Hardhat 3, Solidity tests). |
| `eval/` | Question sets, the script that asks them, and past answers in `eval/results/`. |
| `test/` | `node --test` suites. |
| `deploy/` | Dockerfile, compose file and reverse-proxy block for the public server. |
| `docs/` | Longer documentation. |

## Contracts on Robinhood Chain (chain id 4663)

| Contract | Address |
| --- | --- |
| SeedArchive | `0xb13f23befa8919d4f9235969759670789b96d94e` |
| SeedRegistry | `0xc386fae110909ad1174a1e3d753d29345d9bd003` |
| ReceiptAnchor | `0xeb000c5817032164cd2591f496b62ee86d37848b` |

The archive is permissionless: anyone can publish pieces under any id, so readers keep only pieces whose contract-computed SHA-256 matches the manifest. `SeedRegistry`'s publisher is fixed to the deploying address. The contracts are not audited.

## Documentation

- [docs/models.md](docs/models.md): releases, training data, the arithmetic and training contracts.
- [docs/server.md](docs/server.md): server endpoints, the x402 paid API, Grow, Arena and receipt anchoring.
- [docs/holders.md](docs/holders.md): the token-holder layer (locks, anonymous votes, day passes, stealth payouts).
- [docs/operations.md](docs/operations.md): deploying contracts, publishing releases and running the public server.
- [CHANGELOG.md](CHANGELOG.md): what changed in each release.
- [CONTRIBUTING.md](CONTRIBUTING.md): reporting bugs and sending changes.

## Status

- $SOWRN is live on Pons: `0xd43322ce6ca4263c97b99c66efd80aa7eee6bec2` on Robinhood Chain. The holder layer (SeedLock, CanonVote, StealthPayout) is live on Robinhood Chain; addresses are in `dist/holders.json`.
- v1.0 is served from swornet.com until it is archived on chain.

## Security

See [SECURITY.md](SECURITY.md) to report a vulnerability.

## License

Code: [MIT](LICENSE). Training data keeps its own licences, recorded in each release's manifest (`training.licence`) and in `data/v2/sources.json` and `data/v3/sources.json`.
