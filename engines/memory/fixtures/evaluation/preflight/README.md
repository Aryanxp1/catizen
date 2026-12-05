# Preflight precision/recall evaluation

Measures whether `analyzeImplementationRequest()` surfaces the right remembered fix and stays quiet for
unrelated requests. It scores all 270 fixes in `data/community-fixes.json` against 62 labeled requests
(30 positives, 32 negatives).

- `cases.json` — requests with `expectedFixIds`, language, and a short rationale. Negatives expect an
  empty result. The Fastify serializer request lists two IDs because the corpus contains a duplicate/backport
  of the same defect.
- `eval.mjs` — runs every case, computes metrics, writes JSON to stdout and a human summary to stderr.
- `baseline.json` — same script against `main` before the algorithm changes.
- `results.json` — same script against the current implementation.

## Run

```sh
node fixtures/evaluation/preflight/eval.mjs > fixtures/evaluation/preflight/results.json
```

No setup or network access is required.

## Metrics

- `precision@1` — fraction of positives whose top result is expected.
- `precision@3` — expected results among the returned top 3, divided by the number returned.
- `warning precision` — expected results across all positive warnings divided by all warnings (including
  any negative-case false injections).
- `recall` — micro recall over all expected IDs; `case recall` counts positives with any expected hit.
- `false-injection rate` — negatives that returned at least one constraint.
- Latency is per request over a 270-fix corpus (`p50`/`p95`/`max`).

## Results

| Metric | Baseline (`main`) | Current |
| --- | ---: | ---: |
| precision@1 | 0.0333 | 1.0000 |
| precision@3 | 0.0111 | 1.0000 |
| warning precision | 0.0250 | 1.0000 |
| recall | 0.0323 | 1.0000 |
| F1 | 0.0165 | 1.0000 |
| false-injection rate | 31.25% (10/32) | 0.00% (0/32) |
| latency p50 / p95 | 18.18 / 20.47 ms | 0.62 / 1.93 ms |

`max` latency is still a one-time cold index/JIT cost on the first call (roughly 140-260 ms); steady-state
calls are sub-millisecond at p50 and about 1-2 ms at p95.

## Design notes

Matching requires a concrete product/API anchor (or a saved-fix/boost path), strict language compatibility,
and an independent behavioral signal (shared failure family, rare-token overlap, or title mechanism). A
relative confidence band returns only constraints comparable to the best match, so duplicate/backport fixes
can both appear while sibling fixes from the same library are dropped. Generic family overlap alone does not
match. Very small saved-fix stores (up to three fixes) get a relaxed token/family path so a user's first
saved fix can still be recalled.
