# Security policy

## Reporting a vulnerability

Report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Please do not open a public issue.

Include what you found, how to reproduce it, and what an attacker could do with it. We reply within 72 hours and tell you when a fix ships.

## Scope

- The server in `tools/` (generation API, x402 payments, Grow, Arena, holder relay).
- The browser client in `web/` and the inference engine in `engine/`.
- The contracts in `contracts/contracts/`. SeedArchive, SeedRegistry and ReceiptAnchor are deployed and immutable; a finding there still matters because clients trust what they return.

Out of scope: denial of service through traffic volume, and findings that need a compromised browser or host.

## Known limitations

- **Proposal metadata.** A proposal's id is its ballot round and content hash. Another member who sees a pending proposal can propose the same hash first with a different URI or title, and the original then reverts with `AlreadyProposed`. The hash still pins the text, so a winning proposal is only trained on if the file at its URI matches that sha256. The site shows the hash next to each proposal but does not fetch and check the URI yet.
- **Stealth reward keys** are kept in the browser's `localStorage`. Anyone with access to that browser profile can read them. On a shared machine, download the key backup and then clear the site data.
- **Holder rounds.** A membership locked during a round can vote and propose from the next round, because CanonVote pins the group root when a round's first proposal or vote lands.
