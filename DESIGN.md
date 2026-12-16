# Seed design system

Status: current, 2026-12-15. The owner kept the SEED-01 top of the page (ticker, handheld device, square keys) and the Departure pixel font. Everything below the hero follows the rules here.

## Direction

Seed is a tiny model that lives on chain, so the page uses the model's own data as its pictures. The hero is the SEED-01 handheld, which runs the real model. Below it, every section draws something real: the weight terrain from the actual weights, the 16-block check with real hashes, the training chain from real steps, and the x402 flow as a sequence diagram.

Sections must not all share one layout. Each has its own shape:

| Section | Shape |
| --- | --- |
| Try | Copy left, live console right |
| Right now | Copy left, live feed panel right |
| Proof | Copy left, editable receipt right |
| Where it lives | Full-bleed weight terrain, the 16-block HUD, contracts in one row |
| Grow | Split header, full-width step chain, stat row |
| Arena | The one full-bleed amber band, black text, the hour's word huge |
| Holders | One panel with four cells, each with a small picture of its mechanism |
| Agents | Split header, sequence diagram (agent, server, chain) |
| Next | A three-step timeline |

No plants. No glowing generic 3D. No "heading, lede, three identical cards" bands.

## Color

| Token | Value | Role |
| --- | --- | --- |
| `--black` | `#000000` | Page background (owner requirement: full black) |
| `--ink-1` | `#0b0a08` | Raised surfaces: panels, receipt, HUD |
| `--line` | `#231f1a` | Rules and borders |
| `--bone` | `#f1ece2` | Body and heading text (17.9:1 on black) |
| `--ash` | `#9a9183` | Secondary text (6.9:1) |
| `--amber` | `#ffad33` | Primary: buttons, links, weight art, and the Arena band background |
| `--ember` | `#d8431c` | Weight art only: negative weights. Never used for UI. |
| `--ok` | `#8fd16a` | Verified, match, live |
| `--bad` | `#ff6b5e` | Mismatch, error |

On the amber band, text and buttons are black and the focus outline turns black.

## Typography

- **Display:** Departure Mono (pixel), uppercase, for headlines, big numbers, the device and small HUD labels.
- **UI and body:** Bricolage Grotesque, 400/600, 17px/1.6. Lines run 60 to 72 characters.
- **Data:** IBM Plex Mono 400/500 for hashes, addresses, receipts and HTTP lines, 11.5 to 14px.

The display font is part of the brand. Keep it.

## Spacing and shape

- 8px base: 8 / 16 / 24 / 32 / 48 / 64 / 96 / 136.
- Section padding: clamp(72px, 9vw, 136px).
- Landing content width 1440px, app views 1200px.
- Radius: 0 for the hero keys and art, 4px for the HUD, 16px for panels, 999px for buttons.
- No drop shadows outside the SEED-01 device.

## Components

- **k-btn:** the square SEED-01 button used in the header and hero.
- **Primary button:** amber pill, black text. **Secondary:** outline pill.
- **Panel:** `--ink-1`, 1px `--line`, 16px radius, a top bar for labels.
- **HUD:** dark glass over the terrain, one tile per weight block, green square when its hash matches.
- **Sequence diagram:** three lanes, one arrow per message, the HTTP line in amber under each label.
- **Token bar:** above the header on app pages only, shows the $SOWRN contract address.

## Motion

- Hero: the device boots and the title rises once.
- Terrain: each block's ridges rise the first time the section scrolls into view, 70ms apart.
- Sequence diagram: the five messages draw in order, once.
- Numbers count up once on first view.
- Reduced motion: everything appears at once, with no movement.

## Imagery

- Every picture comes from real data: weights, hashes, steps, prices.
- Icons: inline SVG only (cube mark, X, Telegram, GitHub, copy). No emoji.
