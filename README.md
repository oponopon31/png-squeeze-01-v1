# PNG Squeeze — smallest lossless PNG for screenshots

[![Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/oponopon31/png-squeeze-01-v1/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/oponopon31/png-squeeze-01-v1/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

A lossless PNG compressor for the [png-squeeze-01-run-20261127 competition](https://make.fun/c/png-squeeze-01-run-20261127): one program answers all 8 screenshots of a set in a single run, writing each one back as a PNG in as few bytes as possible, pixel-exact.

## How it works

`main.ts` (Node 22, built-ins only, no dependencies, no network, deterministic) reads `/input/<id>/image.png` and writes `/output/<id>/image.png` for every instance:

1. **Decode** the stored input PNG (inflate + unfilter).
2. **Pick the smallest exact colour type** — palette (at most 256 distinct RGBA colours, with `tRNS` when any alpha is below 255), grey, grey+alpha, RGB, or RGBA — so flat-colour and grey screenshots stop paying 4 bytes a pixel.
3. **Filter each row** three ways (per-row smallest sum of absolute signed bytes, per-row smallest zero-order entropy, and all-Paeth) and deflate each with zlib level 9 under the default and filtered strategies, keeping the smallest output.
4. **Write** only `IHDR` / `PLTE` / `tRNS` / `IDAT` / `IEND`, all CRCs correct, bit depth 8, not interlaced — exactly what the contest's checker accepts.

## Run it locally

```sh
MAKEFUN_INPUT_DIR=path/to/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`PNG_DEBUG=1` prints the colour analysis and the winning filter variant per instance to stderr.

## Practice-set score

Scored with the kit's own scorer on the practice set: **635,123 / 1,000,000** (all 8 instances answered, pixel-exact), against the house baseline's **420,399** on the same set. Whole-set wall time about 11 s locally.

## License

MIT — see [LICENSE](LICENSE).
