# Discovery evaluation on real open-source packages

This directory holds the evaluation harness that proves `exploreScenario` finds **real, historically
fixed** concurrency/caching/state bugs in real JS packages without inventing bugs in code that is
already correct. Raw measurements are in [`results.json`](./results.json).

## Results

Measured on Node `v26.8.2`, `linux-x64`, with `maxRuns=80`, `budgetMs=55000`, `runTimeoutMs=10000`,
`repeats=3`, seeds `7` (buggy), `13` (fixed) and `29` (healthy). Each emitted test was run three times
on the buggy revision and three times on the fixed revision in a fresh `node --test` process.

| Package | Bug / issue | Buggy SHA | Fixed SHA | Found | Runs to find | Buggy wall | Minimized events | Emitted test qualified | False positives on fixed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `async-cache-dedupe` | stale refresh dedupe — [issue #164](https://github.com/mcollina/async-cache-dedupe/issues/164) / [PR #197](https://github.com/mcollina/async-cache-dedupe/pull/197) | `9d7bcdbf8678` | `a469e2a94482` | yes | 11 | 24.2s | 3 | yes (3× fail / 3× pass) | 0 |
| `p-queue` | aborting a queued task — [issue #241](https://github.com/sindresorhus/p-queue/issues/241) / [PR #241](https://github.com/sindresorhus/p-queue/pull/241) | `3bd13ea130b1` | `a64b31663680` | yes | 5 | 31.7s | 3 | yes (3× fail / 3× pass) | 0 |
| `fastq` | abort corrupts the running count — [PR #107](https://github.com/mcollina/fastq/pull/107) | `be305967511b` | `87b02edd259a` | yes | 5 | 23.0s | 4 | yes (3× fail / 3× pass) | 0 |
| `quick-lru` | per-call `maxAge` treated as an absolute expiry — [PR #36](https://github.com/sindresorhus/quick-lru/pull/36) | `6ee4b6e9a739` | `6a9c875c93ae` | yes | 4 | 8.9s | 1 | yes (3× fail / 3× pass) | 0 |
| `p-limit` (healthy) | latest `main` — no known bug | — | `a8a6fbec4e0e` | no | — | 17.0s | — | — | 0 (healthy) |
| `p-timeout` (healthy) | latest `main` — no known bug | — | `4a2445f4e9b7` | no | — | 15.1s | — | — | 0 (healthy) |

- **4 / 4 buggy revisions:** the real historical bug was discovered, confirmed three times, minimized,
  emitted as a `node:test` file, and qualified (fails on the buggy checkout, passes on the fixed one).
- **0 false positives** across the four fixed revisions (80 runs each) and the two healthy packages
  (80 runs each). The fixed revisions also produced no baseline violations.
- Discovery found exactly one confirmed mechanism per buggy revision; duplicate mechanisms were
  deduplicated by the engine's input-masked signature.

### What the counterexamples say

| Package | Minimized violation | Operators that exposed it |
| --- | --- | --- |
| `async-cache-dedupe` | `overlapping stale reads started 3 concurrent upstream fetches for the same key (expected at most 1)` | reorder/duplicate/state-transition |
| `p-queue` | `aborting a queued task did not reject until the running task finished (waited 113ms after abort)` | state-transition/duplicate/cancel |
| `fastq` | `fastq ran 3 workers concurrently with concurrency 1` | state-transition/duplicate/cancel |
| `quick-lru` | `quick-lru dropped a value written with a 60000ms maxAge immediately` | vary-input (with a no-op cancel) |

## How to reproduce

```sh
# from the repository root; this machine's npm omits dev deps unless told otherwise
npm install --ignore-scripts --include=dev
node fixtures/evaluation/discovery/eval.mjs
```

`eval.mjs` calls [`setup-repos.mjs`](./setup-repos.mjs), which:

1. creates bare mirrors of each upstream repository under `.cache/mirrors/` (gitignored);
2. extracts each pinned SHA with `git archive` into `.cache/<package>/<buggy|fixed|healthy>/`;
3. installs only runtime dependencies (`npm install --omit=dev --ignore-scripts`), compiles the
   `p-queue` TypeScript sources with the workspace TypeScript, and stages the scenario module under
   `.catizen/scenarios/`;
4. reuses an existing checkout when its `.catizen/revision` marker matches the pinned SHA.

Nothing upstream is vendored into git; `.cache/` is ignored by this directory's `.gitignore`.

## Scenarios and invariants

Each scenario lives in [`scenarios/`](./scenarios) and is written against the package's documented
public contract, not against the exact historical patch. It is copied into `.catizen/scenarios/`
inside each checkout so that `exploreScenario` can load it as a normal repository scenario.

| Package | Public API exercised | Generic invariant |
| --- | --- | --- |
| `async-cache-dedupe` | `Cache` with `ttl`, `stale`, and a pluggable `StorageInterface` | Overlapping stale reads for one key start at most one upstream revalidation |
| `p-queue` | `PQueue#add`, `AbortController`/`AbortSignal` | Aborting a task that is still queued rejects it with the abort reason before an unrelated running task finishes, and it never executes |
| `fastq` | `fastqueue(worker, concurrency)`, `push`, `abort`, `running` | The pool never exceeds `concurrency`, `running()` never goes negative, and abort only settles queued work |
| `quick-lru` | `set(key, value, { maxAge })`, `get` | A value written with a positive `maxAge` duration is live immediately after the write |
| `p-limit` (healthy) | `pLimit(n)` | Never more than `n` active tasks, every started task completes once |
| `p-timeout` (healthy) | `pTimeout(promise, { milliseconds })` | Pre-deadline settlements pass through; the deadline rejects with `TimeoutError` |

`async-cache-dedupe` uses an in-scenario `StorageInterface` implementation with a controllable
remaining TTL. The code under test is still the package's `Cache`/`Wrapper` stale-refresh path; the
storage only lets the scenario enter the stale window without spending seconds per exploration run.

## Engine hardening

The real-package evaluation exposed two reliability issues that were fixed in the engine:

- **`c0add56`** — minimized schedules are re-run `repeats` times before being trusted; an unstable
  reduction falls back to the already-confirmed original schedule. This prevents emitting a flaky
  regression test after delta debugging deletes a timing/percondition event.
- **`c0add56`** — `Discovery.foundAtRun` records how many exploration runs were spent before the
  mechanism first appeared, which is what the "runs to find" column reports.

An earlier `p-queue` scenario revision revealed a different class of false qualification: when
minimization removed the blocking task, the "aborted while queued" invariant was also satisfied by a
task that had already started. The scenario now records whether the abort happened before the task
started, so a misclassified schedule cannot be emitted as a vaccine. The engine's independent
qualification against the corrected revision is what surfaced the mistake; it is documented here
rather than hidden.

## Honest limitations

- `quick-lru` is a synchronous cache-state bug, not an async one. It is included because the task calls
  for caching/state bugs and because it exercises `vary_input`; the other three are genuine
  concurrency/queue bugs.
- The `p-queue` and `async-cache-dedupe` invariants rely on timing margins (120ms blocker, 40ms
  revalidation) that are much larger than scheduler jitter, but they are still wall-clock based. The
  scenarios are deterministic in every measured run (3/3 confirmations, 3/3 emitted-test repetitions).
- The evaluation pins the two "healthy" packages at their latest `main` revisions as of the run. They
  had no known matching bug; the check is a false-positive probe, not a proof that those packages are
  bug-free.
- `npm run verify` passes all 337 repository tests on the final tree.
