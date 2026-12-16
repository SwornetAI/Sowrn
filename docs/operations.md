# Operations

How the operator deploys contracts, publishes releases and runs the public server. Nothing here is needed to run Swornet locally.

## Deploy to Robinhood Chain mainnet

Every transaction is signed in the operator's own browser wallet. No private key touches this repo.

1. `cd contracts && npx hardhat test && npx hardhat build && node scripts/export.mjs` writes `dist/deploy/contracts.json`.
2. `cd contracts && npx hardhat run scripts/rehearse.mjs` runs the whole deploy on a local EVM, reads every piece back from calldata, loads the release through the site's chain reader, and prints gas per step (about 42.6M gas in total for v0.1, 3.93B for v1.0).
3. Either open `http://localhost:8080/web/deploy.html` and sign in the browser wallet, or put `DEPLOYER_KEY=` in `.env` and run `cd contracts && node --use-system-ca scripts/deploy-mainnet.mjs` (try `DRY_RUN=1` first). The script refuses a key that is not `EXPECT_ADDRESS` and caps spend at `MAX_SPEND_ETH` (default 0.005). Remove the key from `.env` afterwards.
4. Connect the wallet, then deploy contracts, publish the pieces (a manifest or tokenizer over 128 KiB is gzipped first), and register the version. Progress is saved in the browser. A tab closed mid-transaction resumes by waiting on the sent hash, not by sending again.
5. The script writes `dist/deployments/4663.json` (the page offers **Copy deployment record**). Then run `npm run chain-config`.

The contracts are not audited. SeedRegistry's publisher is fixed to the deploying address forever.

## Production server

Swornet runs on a VPS shared with other projects, isolated from them:

- Files in `/opt/seed` only: `app/` (image build context), `data/` (tokens, Grow checkpoints, contributors), `secrets.env` (XAI_API_KEY and X402_FACILITATOR_KEY, mode 600; the facilitator key was generated on the VPS and never left it), `docker-compose.yml` (`deploy/docker-compose.yml`).
- Compose project `seed`, container `seed-web-1`, image `seed-web`. Read-only filesystem, all capabilities dropped, 2 CPUs and 2 GB at most, Docker logging off.
- Port 8790 is bound to a private Docker bridge gateway only: the shared Caddy reaches it, the internet does not.
- The public site needs one site block in the shared Caddyfile (`deploy/Caddyfile.seed`) once a domain points at the VPS.
- `PUBLIC=1` hides the operator deploy page; `TRUST_PROXY=1` reads the client IP from Caddy for per-IP limits, held in memory only.

Update: rebuild the bundle (see `deploy/`), upload to `/opt/seed`, then `docker compose up -d --build` in `/opt/seed`. Never touch the other projects' compose files.

## Token launch checklist

1. Launch the token on Pons. Note its address.
   Write `dist/token.json` as `{ "address": "0x…", "symbol": "SEED" }` (an optional `"pons"` URL overrides the default `https://ponsfamily.com/launchpad/<address>`), rebuild and restart. The CA pill and the "Trade on Pons" button on the site switch on from this file alone, before the holder contracts exist.
2. Decide `LOCK_UNIT`: whole tokens per vote (for example 0.01% of supply).
3. Dry run: `cd contracts && DRY_RUN=1 TOKEN_ADDRESS=0x… LOCK_UNIT=… node --use-system-ca scripts/deploy-holders.mjs`.
4. Put `DEPLOYER_KEY` in `.env`, run the same command without `DRY_RUN`, then remove the key. The script refuses any key that is not `0x0e6b…3aAe`, caps spend at 0.003 ETH, resumes after interruptions, reads the wiring back, and writes `dist/holders.json`.
5. Rebuild and upload the app (`dist/holders.json` is part of it) and restart the container. `/api/health` then shows `holders: true`.

## Domain

`https://swornet.com` has its own site block in the reverse proxy's Caddyfile (`deploy/Caddyfile.seed`). `www.swornet.com` redirects to it with 308.
