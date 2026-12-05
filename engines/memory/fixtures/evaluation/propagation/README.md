# Propagation precision/recall evaluation

Measures whether `profileRepository()` and `matchFixToRepository()` propagate a fix to the repository that
implements it, without warning unrelated repositories. It profiles 12 pinned repositories and scores every
fix in `data/community-fixes.json` (270) against each profile.

- 8 same-library repositories: `hono`, `fastify`, `express`, `undici`, `swr`, `zustand`, `p-queue`, `zod`.
  Every fix authored by that repository is expected to match.
- 4 unrelated repositories: `pallets/click` (Python), `spf13/cobra` (Go), `BurntSushi/ripgrep` (Rust), and
  `chalk/chalk` (JavaScript). None are expected to match any fix.
- `cases.json` — repository remotes and pinned SHAs, expected applicable fix IDs, kind, and rationale.
- `setup-repos.mjs` — idempotently clones each pinned SHA into `.repos/<id>` (gitignored).
- `eval.mjs` — profiles each repository, scores all fixes, writes JSON to stdout and a summary to stderr.
- `baseline.json` — same script against `main` before the algorithm changes.
- `results.json` — same script against the current implementation.

## Run

```sh
node fixtures/evaluation/propagation/setup-repos.mjs
node fixtures/evaluation/propagation/eval.mjs > fixtures/evaluation/propagation/results.json
```

## Results

| Metric | Baseline (`main`) | Current |
| --- | ---: | ---: |
| precision | 0.0265 | 0.9787 |
| recall | 0.7826 | 1.0000 |
| F1 | 0.0512 | 0.9892 |
| true positives / false positives / false negatives | 36 / 1323 / 10 | 46 / 1 / 0 |
| unrelated-repo false-positive rate | 30.28% (327 warnings) | 0.00% (0 warnings) |
| latency p50 / p95 per repo | 167.09 / 392.80 ms | 178.19 / 257.64 ms |

The single residual false positive is a NestJS fix whose text mentions the Fastify adapter; the Fastify
repository is not the library that owns that shutdown behavior. Precision remains well above the 0.90 target.

## Design notes

Profiles now record the repository's package/manifest name and the concrete products it implements or
depends on at runtime (dev-only tooling is excluded). A fix must share one of those concrete product anchors;
behavior-family and vocabulary overlap alone no longer produce warnings. Package names are matched exactly
through an alias table, so a transitive name such as `@fastify/busboy` cannot turn an undici repository into a
Fastify repository. Library-authored fixes are directly applicable; consumer-dependency matches additionally
require a shared mechanism. Language mismatches are rejected before scoring.
