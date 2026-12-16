# Server and APIs

`npm run serve` starts `tools/serve.js` on 127.0.0.1:8080. It serves the static app and a few small APIs, and logs nothing about requests.

## Endpoints

- `GET /api/health` returns `{ ok, grok, grow, x402 }`.
- `POST /api/grok` with `{ prompt, seedAnswer }` returns a second opinion from xAI, labelled unverified. The key is read from `XAI_API_KEY` and never reaches the browser. Limits: JSON only, same origin only, 8 KB body, 2,000-character prompt, 300 output tokens, 12 requests a minute. Set `XAI_MODEL` to change the model (default `grok-4.20-0309-non-reasoning`).
- `dist/deployments/` is not served.

## Paid API (x402)

On when `X402_FACILITATOR_KEY` is set. Payment is USDG on Robinhood Chain (x402 v1, scheme `exact`, network `robinhood`), signed by the buyer as an EIP-3009 `transferWithAuthorization`. The server is its own facilitator: a hot wallet pays the gas, and the USDG goes straight to `X402_PAY_TO` (default `0x0e6be01c4ADd76EF7DE047D02A11995b06f93aAe`).

- `GET /api/x402` lists the resources, prices and `open` (false while the gas wallet holds less than `X402_MIN_GAS_WEI`, default 0.00001 ETH).
- `POST /api/x402/seed` with `{ prompt, settings? }`: 0.001 USDG (`X402_PRICE_SEED`, base units). Returns `{ output, receipt, commitment, replay }`.
- `POST /api/x402/grok` with `{ prompt, seedAnswer? }`: 0.01 USDG (`X402_PRICE_GROK`).

Flow: no `X-PAYMENT` header gives 402 with the terms. With one, the server checks the signature, amount, payee, time window, nonce, balance and a dry run; does the work; then settles on chain and answers 200 with `X-PAYMENT-RESPONSE` (the tx hash). If the work fails, nothing is charged. A used authorization is refused. `node --use-system-ca tools/x402-rehearse.mjs` runs all of this against a local Hardhat node and a USDG test double.

Node on this machine needs `--use-system-ca` to reach HTTPS endpoints; the npm scripts pass it.

## Grow: training in browsers

The **Grow** tab lends a browser tab to training. `tools/grow.js` coordinates, inside the same server:

1. Each step has 32 slots, one training sequence each, chosen by `batchOffsets(step)` exactly as in `train/train.js`.
2. A contributor leases a slot as primary, computes the gradient with `engine/grow-compute.js` and uploads the bytes (about 4 MB). The server checks the bytes against the claimed sha256.
3. A different contributor recomputes the same slot as verifier and sends only the hash. Equal hashes accept the slot. Both earn a point once the step that uses it is applied, unless a check in the same round bans them.
4. The server secretly recomputes 1 in 8 accepted slots, and every disputed one, in `tools/grow-check.js`. A wrong hash bans the session and zeroes its points.
5. When all slots are accepted, gradients are summed in slot order and AdamW runs. `test/grow.test.js` proves the result is bit-identical to a single machine.

Checkpoints go to `data/ckpt` in train.js's format every 10 steps, with validation loss logged as `grow-eval`, so `train/pack.js` packs Grow's output unchanged. Points are not money.

- API: `GET /api/grow/state`, `GET /api/grow/params`, `POST /api/grow/job`, `POST /api/grow/result`. Contributors are identified only by a random id kept in their browser.
- `node tools/grow-client.js [threads] [server]` contributes from the command line.
- Limit: verification by agreement assumes contributors are not one person running many sessions. The spot checks catch a colluding pair with probability 1/8 per slot; real sybil resistance comes with holder-gated sessions.

### Publishing a grown version

Grow's run continues v0.1 and is released as v0.1.1 (v0.2 is the GPU model below). `VERSION=0.1.1 PARENT=<v0.1 model id> node train/pack.js` keeps the other releases in `dist/models/index.json`. The deploy script registers the new version with the current latest as parent, then `npm run chain-config` adds it to `dist/chain.json`. This path has not been rehearsed end to end yet.

## Receipt anchoring

A receipt can be anchored from the Ask view with the user's own wallet: `ReceiptAnchor.anchor(commitment)` publishes only the hash. The Verify view shows when a commitment was first anchored.

## Arena: prompt golf

Points only, no money, no token needed. Every hour a target word is drawn (from the previous round's seed block, so the chain of targets can be checked). Players seal a prompt as `sha256("seed-arena-v1|round|prompt|salt")` during the commit window. Seed's sampling seed is the hash of the first Robinhood Chain block after the window closes, so nobody, the server included, can tune a prompt to it. Players then reveal; Seed plays each prompt and returns a receipt anyone can replay. Score is the position of the target word in the 32-token continuation; beating Seed's own baseline earns 3 points, a hit 1, the round's best +5, and holders with a day pass double their points. Rounds are written to `data/arena/rounds.jsonl`, points to `data/arena/points.json`.

- `GET /api/arena/state`, `POST /api/arena/commit { commitment }`, `POST /api/arena/reveal { prompt, salt }`, all with header `x-seed-session`.
- Commitments of the open round are held in memory: a restart during a round drops that round's commitments.
