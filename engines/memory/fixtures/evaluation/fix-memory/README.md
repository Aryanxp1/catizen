# Fix memory retrieval benchmark

This fixture measures retrieval over a deterministic 600-fix corpus. It contains 24 labeled positive queries (four per family) and 12 `NO_MATCH` distractors. The query labels and target fixes are defined in `corpus.ts` before the measured run. Six distractors are same-domain near misses; six are unrelated UI issues.

## Reproduce

From the repository root, with the local SIE service available at `http://127.0.0.1:18080`:

```sh
node --experimental-strip-types fixtures/evaluation/fix-memory/run.ts
```

The runner uses the configured `SIE_BASE_URL`, `SIE_EMBED_MODEL`, and `SIE_RERANK_MODEL` when set; otherwise it uses the local URL and the model IDs shown below. It creates a temporary SQLite store, embeds all fixes, runs the queries, writes `results.json`, prints the same JSON, then removes the store. The reranker remains enabled for full search. `warmDenseOnly` disables reranking for comparison.

## Measured result

Measured **2026-12-05** (`results.json`, commit `2363935`) against local SIE using `sentence-transformers/all-MiniLM-L6-v2` (384 dimensions) and `cross-encoder/ms-marco-MiniLM-L-6-v2`; batch size 32, max in-flight 4, with adaptive L3 reranking and shortlist applicability / contradiction filtering enabled.

| Pass | Recall@1 | Recall@3 | MRR | Distractor false positives | Query p50 | Query p95 |
|---|---:|---:|---:|---:|---:|---:|
| Cold hybrid + adaptive rerank | 24/24 (1.00) | 24/24 (1.00) | 1.00 | **0/12 (0.0%)** | 422.7 ms | 644.5 ms |
| Warm hybrid + adaptive rerank | 24/24 (1.00) | 24/24 (1.00) | 1.00 | **0/12 (0.0%)** | **304.6 ms** | **431.8 ms** |
| Warm dense-only | 24/24 (1.00) | 24/24 (1.00) | 1.00 | 2/12 (16.7%) | 60.9 ms | 97.7 ms |

### Comparison against 2026-12-04 baseline

Before adaptive reranking and root-cause applicability / contradiction filtering (2026-12-04 baseline):

| Pass | Recall@1 | MRR | Distractor false positives | Query p50 | Query p95 |
|---|---:|---:|---:|---:|---:|
| Cold hybrid + rerank (baseline) | 24/24 (1.00) | 1.00 | 5/12 (41.7%) | 2703.8 ms | 4793.0 ms |
| Warm hybrid + rerank (baseline) | 24/24 (1.00) | 1.00 | 5/12 (41.7%) | 408.8 ms | 1742.0 ms |
| Warm dense-only (baseline) | 24/24 (1.00) | 1.00 | 7/12 (58.3%) | 60.0 ms | 90.2 ms |

With shortlist applicability checking (prerequisite + contradiction detection) and adaptive L3 reranking (capped at top-5 candidates and bypassed on confident top-1 hits), all 6 same-domain near misses and all 6 unrelated distractors are rejected (**0/12 false positives**, down from 5/12) while maintaining **24/24 Recall@1** and cutting warm hybrid p95 latency from **1742.0 ms to 431.8 ms** (**4.0× faster**).

“Cold” is the first query pass after document embedding, with query embeddings uncached. “Warm” repeats the same queries and benefits from SIE's query embedding cache; adaptive reranker calls still run when required. Query timings include lexical lookup, the 600-vector scan, shortlist applicability verification, query embedding when uncached, and reranking when enabled. Full per-query outcomes, returned candidates/scores, and model provenance are in `results.json`.

## Caveats

- The corpus is synthetic, not sampled from production fix history. Its variety and near misses are hand-authored, and its 24 positive targets are deliberately represented in the corpus. These recall and false-positive rates are not production estimates.
- Latency depends on the machine running the local SIE server and its model/runtime state. That host's hardware was not recorded. The observed latency varied substantially between the first and repeated passes; use this run as a reproducible local benchmark, not a hardware-independent service-level guarantee.
- A `NO_MATCH` false positive means the search returned at least one candidate, even when the candidate might still help a human investigate.
