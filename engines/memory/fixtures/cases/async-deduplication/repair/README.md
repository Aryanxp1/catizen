# Verified repair: async-cache-dedupe #164 stale refresh dedupe

`repair.patch` is an independently written, one-file repair (`src/cache.js`) at the buggy revision
`9d7bcdbf867885245747fa62567f07056c229fa0`. It is not the upstream fix (`a469e2a`, PR #197), which uses a
`staleDedupes` set and also clears it in `clear()`. This repair uses a `staleRefreshes` set:

- a stale hit starts a background refresh only when no refresh for that key is pending;
- the key is removed when that refresh settles (`.finally`), so a failed refresh does not block later ones;
- `clear()` is intentionally unchanged, so this repair only touches the stale-refresh branch.

## Replay

Prerequisites: the local clone at `/path/to/async-cache-dedupe` containing `9d7bcdbf…`, the baseline image
`catizen-async-cache-dedupe:9d7bcdbf…` (built by `fixtures/cases/async-deduplication/qualify.ts`), and
`catizen-runner:kickoff`.

```sh
node fixtures/cases/async-deduplication/repair/verify-repair.ts /path/to/async-cache-dedupe > evidence.json
npm run typecheck
```

`verifyReviewedRepair` (`packages/engine/src/repair/verify.ts`) then:

1. checks the patch digest against the approval and that only `src/cache.js` changes;
2. applies the patch in a disposable detached worktree;
3. replays the frozen manifest and reviewed adapter 3× on the baseline image (must all `FAIL`, identical output)
   and 3× on the repaired image (must all `PASS`, identical output), with `--network none`;
4. runs the target checks in the repaired worktree: dependencies from `suite-lock.json` (`npm ci --ignore-scripts`,
   network only for that install), then the offline test subset, `eslint` and `tsd` under `--network none`;
5. re-hashes `../vaccine.json`, `../adapter.mjs`, `repair.patch` and `suite-lock.json` and refuses the result if any changed.

The repaired image is built from `subject/Dockerfile` on `catizen-runner:kickoff` with the repaired `index.js`
and `src/`, labelled `org.catizen.repair.digest`.

## Digests

| Item | Digest |
| --- | --- |
| `repair.patch` | `sha256:81e89a64f0238a2bbd1099a651c0722175372afb71cc2de33082525db6a92e1c` |
| `suite-lock.json` | `sha256:c89dd2c67cf20cc10019d10995667c45d907d0d8c5b372f1aab2daf4ca1ab4ae` |
| `../vaccine.json` | `sha256:1cdc9b461801b76069abb076966e1179012ff78dd359537adc5eff3f131c382f` |
| `../adapter.mjs` | `sha256:e3b50c6757c8316baefeaff5b3de03d9c4df551e29715336e71627711cfcf861` |
| manifest (`digestJson`) | `sha256:37ccfb2ebe217e58346504358aa3ebc1064e4fda9c2af3be073dc460f5e8143f` |
| buggy image ID | `sha256:927f117368a3dac5bb9ce03d482a5fa2fd6793ba3eff6b21430de1a9871b2bb8` |
| repaired image ID | `sha256:22e29d5c040264b3a055c918cb7d9e0e737c49f3c328b3d4771d2ae56adfa2c8` |
| before output (3× FAIL) | `sha256:f83986d546bc6b8f6b69b87dcb44b2915ed20c5782a73bb76722b02eed508757` |
| after output (3× PASS) | `sha256:9be83e21c9d09035ec3ab40df33d4881cfb03b674ff5f1f16dcffdfc61fd3d2b` |

## Measured results

Recorded in [`evidence.json`](evidence.json) from the run above (`executionNetwork: "none"`):

- Before (buggy image): 3 of 3 `FAIL`, identical output digest.
- After (repaired image): 3 of 3 `PASS`, identical output digest.
- Changed paths: `src/cache.js` only.
- Target checks on the repaired worktree: offline suite `ℹ tests 103; ℹ pass 103; ℹ fail 0`; `eslint` exit 0; `tsd` exit 0.
- Same offline suite on the buggy revision: `ℹ tests 103; ℹ pass 103; ℹ fail 0`; `eslint` exit 0; `tsd` exit 0.
- Experiment observed value (checked with a separate `runIsolated` probe, not part of `evidence.json`): buggy `4`, repaired `1`.
  The cold-dedupe control observed `1` and held on both images.
- `npm run typecheck` exit 0 (includes `fixtures/**/*.ts`).

## Caveats

- **Partial upstream suite.** Upstream's `npm test` runs every `test/*test.js` file with `borp --coverage --check-coverage`,
  then `tsd`. The offline run covers the 8 files that need no external service: `cache`, `clear`, `stale`,
  `storage-base`, `storage-custom`, `storage-memory`, `ttl`, `util`. It excludes `base`, `transformer` and
  `storage-redis` (they need a Redis server on localhost; with `--network none` they hang), and
  `storage-memory.cloudflare` (needs `wrangler`). Coverage thresholds and the browser tests are not run.
- **Suite lock.** Upstream ships no lockfile at this revision. `suite-lock.json` was resolved from the buggy `package.json`
  with `npm install --package-lock-only --ignore-scripts`. npm then picked `mnemonist@0.40.8`; the `mnemonist` and
  `obliterator` entries were replaced with the `0.40.3` entries from `subject/package-lock.json`, so the suite uses
  the same runtime versions as the replayed image. The `^0.40.3` range in `package.json` is still satisfied.
- **Scope.** The experiment exercises successive stale calls while one refresh is pending, not a same-tick burst
  (same-tick calls are coalesced by the ordinary `dedupes` map on both revisions). It uses in-memory storage only.
- Replay depends on the local runner image and Docker; the verifier is not a substitute for upstream CI.
