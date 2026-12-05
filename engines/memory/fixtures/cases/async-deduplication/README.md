# async-cache-dedupe #164: stale refresh calls are not deduplicated

This case checks the deduplication contract of [`async-cache-dedupe`](https://github.com/mcollina/async-cache-dedupe). A cached entry can stay usable for a `stale` window after its `ttl`. When a call hits that stale window, the library returns the cached value and refreshes it in the background. Further calls for the same key while that refresh is still in flight must reuse the refresh instead of executing the source function again.

Upstream issue [#164](https://github.com/mcollina/async-cache-dedupe/issues/164) reports that the refresh path bypasses deduplication: repeated requests for a stale key each start their own background refresh. Upstream pull request [#197](https://github.com/mcollina/async-cache-dedupe/pull/197) added a `staleDedupes` set so the first refresh owns the key until it settles. The fix shipped in `v3.4.0`.

## Pins

- Upstream repository: <https://github.com/mcollina/async-cache-dedupe>
- Issue: <https://github.com/mcollina/async-cache-dedupe/issues/164>
- Fix pull request: <https://github.com/mcollina/async-cache-dedupe/pull/197>
- Buggy revision: `9d7bcdbf867885245747fa62567f07056c229fa0` (parent of the fix)
- Fixed revision: `a469e2a944823bfddcb5d211eff58100141c8aa0`
- Upstream license: MIT; see the pinned upstream `LICENSE`. Attribution remains with Matteo Collina and contributors.
- Runtime: Node.js 24.23.0 in the sandbox image; replayed here with Node `v26.8.2` for the standalone script.
- Target dependencies: `mnemonist@0.40.3` and `safe-stable-stringify@2.5.0`, locked in [`subject/package-lock.json`](subject/package-lock.json).
- Reference control: `p-memoize@7.1.1`, locked in [`reference/package-lock.json`](reference/package-lock.json).

## What the experiment does

The adapter uses the public in-memory cache with `ttl: 1` and `stale: 100` seconds. The defined function blocks on a deferred, so a background refresh stays pending while the replay observes it.

1. Prime the key and resolve the first execution.
2. Wait 1500 ms, which is past the one-second TTL but well inside the stale window.
3. Make four successive calls for the same key. Each call receives the stale value and starts or joins a background refresh.
4. Read how many times the source function ran after priming, before releasing the refresh.

The oracle is `refresh executions == 1`. On the buggy revision each stale call starts its own refresh, so the observed value is `4`. On the fixed revision the first refresh owns the key and the observed value is `1`.

The control uses four simultaneous cold calls for one key. The ordinary `dedupes` map coalesces them on both revisions, so the control observes `1` and passes on both. This isolates the stale-refresh path rather than the ordinary in-flight path.

## Replay

From the Catizen root, with a local `async-cache-dedupe` clone containing both revisions:

```sh
npm ci --include=dev --ignore-scripts
docker build -f packages/runner/Dockerfile -t catizen-runner:kickoff .
node fixtures/cases/async-deduplication/qualify.ts /path/to/async-cache-dedupe
```

`qualify.ts` builds one image per pinned revision from a `git archive`, then runs the same manifest and reviewed adapter three times against each image in a network-disabled, read-only, resource-limited container. The build step uses `--network host` because this environment's default Docker bridge has no DNS; the experiment containers themselves still use `--network none`.

To repeat the check with images from an earlier run, pass `--reuse-images` in place of the clone path.

Each JSON line records the revision, attempt, lockfile digest, image ID, adapter and manifest digests, the control trace, and the experiment trace.

### Standalone upstream replay

From an isolated checkout of either pinned revision, install the two runtime dependencies without running package scripts, then run the replay:

```sh
npm install --no-save --ignore-scripts --no-audit --no-fund --package-lock=false mnemonist@0.40.3 safe-stable-stringify@2.5.0
node /path/to/replay.mjs "$PWD"
```

On the buggy revision the script exits `1` with `AssertionError: stale refresh calls must coalesce, observed 4`. On the fixed revision it exits `0` and prints:

```json
{"control":"PASS","regression":"coalesced","refreshCalls":1}
```

### p-memoize reference control

`p-memoize` is a mature async memoizer whose documentation states that concurrent calls with the same key share one execution. The reference script checks that claim as an external passing control:

```sh
cd fixtures/cases/async-deduplication/reference
npm ci --ignore-scripts
node replay.mjs
```

It prints `{"reference":"p-memoize@7.1.1","control":"PASS","executions":1}`.

This reference control only shows that the abstract concurrent-coalescing oracle is satisfiable by another public implementation. It is not evidence about `async-cache-dedupe`, and the `p-memoize` documentation by itself does not prove the target bug. The target finding rests on upstream issue #164, PR #197, the pinned source diff, and the replay below.

## Verification recorded

The commands above were run against detached checkouts of the exact pinned SHAs with Node `v26.8.2`, npm `12.2.3`, and Docker `29.10.1`. Results:

- Buggy revision `9d7bcdbf8678`: three of three attempts `FAIL`; control `1`, experiment `4`.
- Fixed revision `a469e2a94482`: three of three attempts `PASS`; control `1`, experiment `1`.
- Control `concurrentColdDedupe` passed on all six attempts.
- Lockfile digest: `sha256:d86a92ac08db9f52f8d296e8a4483547ca910676068ebfe794b6dffb3ea94c5a`.
- Adapter digest: `sha256:e3b50c6757c8316baefeaff5b3de03d9c4df551e29715336e71627711cfcf861`.
- Manifest digest: `sha256:37ccfb2ebe217e58346504358aa3ebc1064e4fda9c2af3be073dc460f5e8143f`.
- Buggy image: `sha256:15230b8e0942dc85988db3480c763c27055004a3a544e0182e603711ad533ff9`.
- Fixed image: `sha256:f79cb1e3a4c9cbb35a8134e80f7291cf36653f8dad7b0a04e9ddb311a6725f36`.
- Standalone replay: buggy exit `1` with observed `4`; fixed exit `0` with `refreshCalls: 1`.
- `p-memoize@7.1.1` reference: `PASS`, `executions: 1`.

## Limits and negative results

- The replay uses the in-memory storage. It does not qualify Redis or any distributed storage.
- The bug is specific to the stale-refresh path. Four stale calls issued in the same tick are still coalesced by the ordinary `dedupes` map, so the experiment issues successive requests while the background refresh is pending. This matches the in-flight deduplication contract but is not a same-tick burst.
- The replay waits 1500 ms to enter the stale window because the storage clock has one-second granularity. The stale window is deliberately much larger (`100` seconds) to avoid boundary flakiness.
- No security or exploit reproduction was performed. This is a functional duplicate-execution replay only.
- The fix commit also touches `clear()` cleanup; this case only exercises the stale-refresh branch.
