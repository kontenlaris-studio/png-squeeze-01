<div align="center">

<img src="assets/logo.png?v=1" width="280" alt="png-squeeze-01 logo">

Squeeze screenshots into the smallest lossless PNG

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&labelColor=FF7A00&color=0A1931)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge&labelColor=FF7A00&color=0A1931)](LICENSE)
[![By Kontenlaris Studio](https://img.shields.io/badge/By-Kontenlaris%20Studio?style=for-the-badge&labelColor=FF7A00&color=0A1931)](https://github.com/kontenlaris-studio)

</div>

# png-squeeze-01 — Squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/kontenlaris-studio/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/kontenlaris-studio/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A single Node 22 program (`main.ts`, no dependencies, no installs) that
answers all eight 1280×720 RGBA screenshots of a set in one run, writing
each as a lossless PNG in as few bytes as it can. Every pixel's RGBA
decodes exactly, transparent pixels included.

## How it squeezes

- **Colour-type reduction.** Grey images go to type 0 (or 4 with alpha),
  opaque colour images to type 2, a single transparent colour to a `tRNS`
  key instead of an alpha channel, and images with at most 256 colours to
  a palette (type 3), tried in both count order and luminance order, with
  transparent entries first so `tRNS` stays short.
- **Filter search.** For the channel form, one pass computes all five PNG
  filters for every row and keeps eight candidate streams: the five fixed
  filters, minimum-sum, fewest-distinct-pairs, and a brute-force row
  choice weighed by a real level-6 deflate of the row against the 32 KiB
  before it. Candidates are ranked by a level-6 deflate; the best one or
  two are re-compressed at level 9 with both the default and the filtered
  strategy, and the smallest wins.
- **Deterministic by construction.** A fixed amount of work per image: no
  clock, no environment reading, no randomness — two runs write identical
  bytes. Only Node built-ins are used; the whole repository is one small
  TypeScript file plus this README, a LICENSE and the owner claim.

## Measured on the kit's practice set (single CPU)

| instance | theme | scale bytes | ours | points |
|----------|-------|------------:|-----:|-------:|
| i001 | flat | 13,547 | 12,496 | 718 |
| i002 | rich | 55,063 | 52,273 | 700 |
| i003 | alpha | 107,892 | 108,046 | 666 |
| i004 | grey | 110,521 | 106,187 | 693 |
| i005 | flat | 18,669 | 16,552 | 742 |
| i006 | rich | 185,295 | 178,673 | 690 |
| i007 | alpha | 64,285 | 60,890 | 702 |
| i008 | grey | 26,807 | 24,900 | 714 |

Total score **703,254** on the practice set (house baseline
fixed-paeth scores 420,399 there; the scale compressor itself is
666,667). Single-CPU runtime on the practice set: ~16 s of the 60 s
wall budget. The final set is drawn after entries close, so these are
practice numbers, not a promise — but the same fixed pipeline runs on it.

## Layout

- `main.ts` — the whole program: PNG decoder, analysis, palette and
  channel forms, filter search, zlib level-9 finish, PNG writer.
- `LICENSE` — MIT.
- `.makefun/owner.json` — claim file for the entry's payout wallet.
