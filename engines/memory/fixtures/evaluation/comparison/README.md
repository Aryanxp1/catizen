# A / B / C comparison: vaccine → repository

For the four frozen pairs, does ranking the repository's files put the file that the upstream fix touched near the top?
The three arms differ in what they see and in how they rank:

- **A-frontier-only**: a frontier model with no Catizen retrieval, no chunks, and no repository hints.
- **B-lexical**: Catizen `matchVaccineToRepository`, BM25 only.
- **C-sie-full**: Catizen `matchVaccineToRepository`, SIE dense + reciprocal rank fusion + SIE cross-encoder rerank.

`A-control-blind` is an extra control, not one of the three arms. It is Arm A with paths and exported names replaced by
opaque IDs. It measures how much of Arm A's result depends on recognising the public repositories.

Reproduce (needs the local SIE server and an authenticated `claude` CLI on `PATH`; override the binary with `CLAUDE_BIN`):

```sh
SIE_BASE_URL=http://127.0.0.1:18080 SIE_ALLOW_INSECURE_HTTP=true \
SIE_EMBED_MODEL=sentence-transformers/all-MiniLM-L6-v2 \
SIE_EXTRACT_MODEL=urchade/gliner_multi-v2.1 \
SIE_RERANK_MODEL=cross-encoder/ms-marco-MiniLM-L-6-v2 \
node fixtures/evaluation/comparison/run.ts '{"p-queue-source":"<clone>","qyu-transfer":"<clone>","swr-source":"<clone>","async-cache-dedupe-source":"<clone>"}' > fixtures/evaluation/comparison/results.json
```

## Inputs

- **Frozen**: `fixtures/evaluation/retrieval/cases.json` (sha256 `391d3fa37fec…`, recorded in `results.json`). Pairs,
  revisions, and relevant-file labels are read, never edited.
- **Vaccines**: the same three manifests as the retrieval harness. Qyu uses the p-queue vaccine.
- **Arm A prompt**: the vaccine's title, contract, prerequisites, and exclusions. Then the indexed file list at the
  pinned commit, each path with its exported symbols. Excluded: provenance URLs and SHAs, operations, the experiment
  and oracle, chunk excerpts, and any hint about the repository. The model gets no tools and runs in an empty temporary
  directory with `--no-session-persistence`. It returns `{"files":[...]}` (top 5), with a 60 s timeout per pair.
- **Arm B and C**: the full chunk corpus, `maxDocuments` 5000, identical limits to the retrieval harness.
- **Scoring**: file-level. A file's rank is the position of its first chunk in the arm's ranking. Arm A returns five
  files, so `mrrAt5` is the apples-to-apples MRR. The `mrr` field uses each arm's own list, and B and C use their
  candidate union.

## Results (four pairs, all scorable)

All four frozen pairs now index their labelled relevant files (`corpusComplete: true`, `relevantMissing: []`) after
commit `f6f9241` fixed the `secretContent` false positive in `packages/indexer/src/index.ts` that had dropped
`src/QyuBase.ts` (matching TypeScript `private` class modifiers). The frozen labels in `cases.json` were not changed.

| Metric | A-frontier-only | A-control-blind | B-lexical | C-sie-full |
| --- | ---: | ---: | ---: | ---: |
| recall@1 | 4/4 | 1/4 | 0/4 | 0/4 |
| recall@5 | 4/4 | 3/4 | 3/4 | 3/4 |
| MRR (own list) | 1.000 (top 5 only) | 0.350 (top 5 only) | 0.254 | 0.327 |
| MRR@5 | 1.000 | 0.350 | 0.229 | 0.292 |
| Wall ms, total (mean per pair) | 35,540 (8,885) | 34,211 (8,553) | 292 cold / 243 warm (73 / 61) | 206,144 cold / 8,895 warm (51,536 / 2,224) |
| Model or SIE calls | 4 Claude calls | 4 Claude calls | 0 | 201 SIE requests: 193 embedding batches and 4 rerank calls on cold, 4 rerank calls on warm |
| Input / cache-create / cache-read / output tokens | 12,642 / 20,046 / 48,100 / 777 (81,565 total) | 2,104 / 17,496 / 48,100 / 402 (68,102 total) | n/a | n/a |
| Reported cost (USD) | 0.139323 | 0.122114 | 0 | unknown (SIE reports no usage) |

Per-pair first relevant file rank (cold; warm reproduced cold rankings identically for B and C):

| Pair (split) | A-frontier-only | A-control-blind | B-lexical | C-sie-full |
| --- | ---: | ---: | ---: | ---: |
| p-queue-source (development) | 1 | 1 | 3 | 7 |
| qyu-transfer (held-out) | 1 | 5 | 3 | 3 |
| swr-source (development) | 1 | 5 | 10 | 3 |
| async-cache-dedupe-source (development) | 1 | not ranked | 4 | 2 |

## Timing and calls

- **Arm A**: one Claude CLI call per pair, 8.3–9.5 s wall each. Cost is the CLI's reported `total_cost_usd`, which
  includes CLI context overhead on every call (cache creation and reads). Cache state affects the cost, so the figure is
  not a clean price per task.
- **Arm B**: BM25 is about 61–73 ms per pair, cold and warm alike. It makes no SIE calls.
- **Arm C**: each pair uses a fresh client and content cache, so cold time includes embedding every chunk through SIE.
  Warm time is the SIE rerank call alone. The warm pass embedded nothing: all 5,972 texts were served from the client
  cache (cache hits per pair equal the chunk count plus the query). Cold per-pair times were 28.7 s (p-queue), 12.2 s
  (Qyu), 128.6 s (swr) and 36.5 s (async-cache-dedupe). Warm times were 1.8 s, 2.0 s, 2.5 s and 2.6 s.
- **Budget**: `unknownUsageRequests` is 201, and `settledCredits` is 0. SIE reports no usage, so C's cost is unknown.

## Caveats

- **Contamination.** p-queue, Qyu, swr and async-cache-dedupe are public repositories, and Arm A's named file list lets
  the model recognise them. When paths and exported names are anonymised (`A-control-blind`), Arm A's recall@1 falls
  from 4/4 to 1/4 and MRR falls from 1.000 to 0.350—close to local `C-sie-full` (MRR 0.327, MRR@5 0.292) at zero
  frontier-model token cost. Read Arm A's named lead as mostly recognition plus path structure, not task skill on unseen
  code. Arms B and C see the same source excerpts as the retrieval harness, so the blind control is not a like-for-like
  comparison for them either.
- **Not the same task.** Arm A sees paths and exported symbols only. It cannot read file bodies, tests, or the README,
  and it has no verifier. Arms B and C score excerpts of every chunk. Arm C's rerank only reorders the top 20 fused
  candidates. B and C's `mrr` also depends on the union of top-30 dense and top-30 lexical chunks, so a relevant file
  outside that union scores 0.
- **Single samples.** Each Arm A pair is one stochastic sample with no repeats. Earlier development runs showed stable
  recall/MRR with minor variation in lower-ranked files and reported cost. Cold SIE times also varied between retrieval
  runs (swr, Arm C cold: 116–136 s across runs). Treat differences under about 15% as noise.
- **Four pairs.** Three are development pairs and one is held out, which is not enough for statistical claims. The
  numbers show direction only.
