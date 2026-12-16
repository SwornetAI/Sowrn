# Security policy

## Reporting a vulnerability

Report it privately through GitHub: [open a draft security advisory](https://github.com/SwornetAI/Sworn/security/advisories/new), or open the repository's **Security** tab and choose **Report a vulnerability**. Please do not open a public issue.

Include what you found, how to reproduce it, and what an attacker could do with it. We reply within 72 hours and tell you when a fix ships.

## Scope

- The server in `tools/` (generation API, x402 payments, Grow, Arena, holder relay).
- The browser client in `web/` and the inference engine in `engine/`.
- The contracts in `contracts/contracts/`. SeedArchive, SeedRegistry and ReceiptAnchor are deployed and immutable; a finding there still matters because clients trust what they return.

Out of scope: denial of service through traffic volume, and findings that need a compromised browser or host.

## Known limitations

Holder contracts (not deployed yet):

- **Same text, several entries.** A proposal's id covers its content hash, URI and title, so the same hash can sit on a ballot more than once with different metadata, and votes count per entry. The site shows each entry's sha256. A text is only trained on if the file at its URI matches that hash.
- **Copied lock commitments.** Anyone can copy a pending lock's identity commitments into a lock of their own, and the original then reverts. The copier ties up one unit for at least the minimum lock time. The page skips identities that are already in the group, so the next attempt goes through.
- **Withdrawals during busy periods.** A withdrawal reverts if another lock or withdrawal changes the group before it is mined. The page rebuilds it and asks again, up to three times.
- **Token type.** SeedLock works with plain ERC-20 tokens. It refuses fee-on-transfer tokens; a rebasing token could leave the last withdrawals short.
- **Stealth announcements** come from StealthPayout, not the canonical ERC-5564 Announcer, so a wallet has to scan that contract. Each announcement names the payer, so payments from one payer can be grouped; the recipients cannot be linked.
- **Holder rounds.** A membership locked during a round can vote and propose from the next round, because CanonVote pins the group root when a round's first proposal or vote lands.

Deployed contracts (immutable):

- **SeedArchive** lets anyone publish a piece under any manifest id. Readers never trust a piece for being there: `engine/chain.js` and `web/verify.mjs` pick pieces by their sha256 and check the manifest against the model id. A manifest or tokenizer over the 128 KiB piece limit is stored gzipped; for those, readers inflate at most the 32 earliest other pieces at that index, each capped at 4 MiB. Someone who published 32 or more junk pieces there before the real one could stop a chain-only load, but could not change what loads.
- **SeedRegistry** has one publisher key, fixed at deploy. If it leaked, fake versions could be added and the key cannot be rotated. Check model ids against the releases table in the README.
- **ReceiptAnchor** only proves that a hash was published at a time. To check a receipt, recompute its commitment from the receipt itself, as the Verify view does. `provenAt` does not separate leaves from inner nodes, so it is not used for batched receipts.

In the browser:

- **Stealth reward keys** are kept in the browser's `localStorage`. Anyone with access to that browser profile can read them. On a shared machine, download the key backup and then clear the site data.
