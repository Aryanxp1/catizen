# Stale-refresh deduplication transfer research

## Reviewed target: stale-while-revalidate-cache

`stale-while-revalidate-cache` 3.4.2 is an independently maintained TypeScript cache helper by JP Erasmus and contributors (MIT). It is not `async-cache-dedupe`, the library the vaccine was derived from. Its npm tarball integrity is `sha512-SZFJpZU77ce8+orZ25gEfx92wrcnX9yGi70xnp6FgOK/MGm8cvmu0ynMkWsiT3f9ZYs7E3JE6DHTTnNVgI43FQ==`, and `fixtures/transfer/stale-refresh-target/package-lock.json` pins it. npm reports `gitHead` `b3760e5cb06ed775dff3314b3f44c6b065b781f2`, but GitHub returns no commit for that SHA in `jperasmus/stale-while-revalidate-cache`, so the tarball integrity is the pin of record. Repository: <https://github.com/jperasmus/stale-while-revalidate-cache>.

**Decision: affirmative equivalent for same-key stale-refresh deduplication.** The README states that concurrent invocations for the same cache key are deduplicated. The 3.4.2 `dist/index.js` source confirms it:

- A value older than `minTimeToStale` but within `maxTimeToLive` is returned immediately with `status: 'stale'`, and `revalidateOnce` starts a background revalidation (lines 802–813).
- `revalidateOnce` stores the revalidation in `inFlightRevalidations`, keyed by the cache key, and returns the existing promise to any later call while it is pending (lines 752–767).

This matches the vaccine contract: while a stale entry refreshes, further same-key calls reuse the in-flight refresh instead of calling the source function again.

The vaccine's `ttl 1` / `stale 100` (seconds) map to `minTimeToStale: 1000` and `maxTimeToLive: 100000` (milliseconds). The replay uses the in-memory storage the vaccine specifies.

**Scope:** this establishes in-process, same-key deduplication of a stale refresh, plus the cold-miss dedupe control. The `inFlightRevalidations` map belongs to one `createStaleWhileRevalidateCache` instance. It does not establish cross-process or distributed deduplication. The exclusions in the vaccine, Redis storage and different keys, still apply.

## Non-applicable controls

| Candidate and pin | Source-backed behavior | Decision |
| --- | --- | --- |
| [p-memoize 9.0.0](https://github.com/sindresorhus/p-memoize/tree/49be452fa90183f04d7225b0f46ddd25a915febf) (MIT) | `promiseCache` shares a pending promise per key, so concurrent cold calls run the function once (`dist/index.js`, around line 83). The default `cache` keeps each value for the lifetime of the memoized function. Time-based expiry requires a caller-supplied `cache`, and no path serves an expired value while refreshing in the background. | Non-applicable as the stale-refresh contract. It shows the cold-dedupe behavior that the `concurrentColdDedupe` control checks, but it has no stale window. |
| [memoizee 0.4.17](https://github.com/medikoo/memoizee/tree/6aa37460d9c996e737cad3f127a7ed1b7af9d168) (ISC), `maxAge` with `preFetch` | `ext/max-age.js` deletes an entry with `conf.delete(id)` when `maxAge` expires, so no value is served past that age. Its `preFetch` path (lines 47–70) deletes the entry and re-invokes the function in the final part of `maxAge`, so the cached value is not served during the refresh. | Non-applicable: a plain TTL cache with refresh-ahead. There is no stale window, so the stale-refresh contract does not apply. |

**Rejected candidate:** `lru-cache` 11.5.4 is the first library that comes to mind for `fetchMethod` with `allowStale`, but its license is BlueOak-1.0.0, not MIT or ISC, so it was not used.

No other package was promoted. This record covers the candidates above and is not an exhaustive survey of every JavaScript cache package.

## Isolated replay

`fixtures/transfer/stale-refresh-target/adapter.mjs` binds the unchanged `fixtures/cases/async-deduplication/vaccine.json` operations to `stale-while-revalidate-cache` 3.4.2. The whole schedule runs inside one `runIsolated` container, and `replay.ts` checks the result. The control is `concurrentColdDedupe` (four concurrent cold calls). The experiment is `prime`, `age` (1.5 s), a burst of four stale calls, and an observation of the refresh count.

`Dockerfile` pins the runner base image as `catizen-runner:kickoff` and copies in only the locked package. Reproduce from the repository root:

```sh
npm ci --prefix fixtures/transfer/stale-refresh-target --ignore-scripts --no-audit --no-fund
docker build --network none --build-arg RUNNER_IMAGE=catizen-runner:kickoff \
  -t catizen-stale-refresh-transfer:3.4.2 fixtures/transfer/stale-refresh-target
node fixtures/transfer/stale-refresh-target/replay.ts
```

Recorded run, `docker image inspect` and `replay.ts` output (`fixtures/transfer/stale-refresh-target/evidence.json`):

- Image ID: `sha256:8dc9fe6e0e300a9559d32b7e81d34b4a75ac3778882bb69eb55f3e5f077510ab`, label `org.catizen.source.revision` = the tarball integrity above.
- Adapter digest: `sha256:21d3ae0c1dd0adbc6a168d13a59a20ce8236bf985bf1d0b275c65c276ce89943`.
- Package lock digest: `sha256:1f7a7c52ed6bddd250ed123188882405f0e0766a776a58c982f274e0049f80c9`.
- Manifest digest (unchanged vaccine): `sha256:37ccfb2ebe217e58346504358aa3ebc1064e4fda9c2af3be073dc460f5e8143f`.
- Three isolated runs, all `PASS`, all with output digest `sha256:9be83e21c9d09035ec3ab40df33d4881cfb03b674ff5f1f16dcffdfc61fd3d2b`. The control observed `1` cold-burst call. The experiment observed `1` refresh after four stale calls.

The replay was also rerun after a type-only change, and the output matched the recorded digests.

**Negative check (local, not isolated):** a copy of the 3.4.2 dist with the in-flight reuse line removed from `revalidateOnce`, run through the same vaccine and adapter, returns `FAIL` with `observed = 4`. The oracle distinguishes a deduplicating target from a non-deduplicating one. This is a local check on a modified copy, not an independent faulty target in the sandbox.

## Caveats

- The vaccine's ttl and stale window map to `minTimeToStale` and `maxTimeToLive`, converted from seconds to milliseconds.
- The vaccine's `staleBurst` awaits each stale call before issuing the next. The background refresh stays pending until `release`, so every stale call after the first overlaps an in-flight refresh. That overlap is what the replay exercises. Same-tick bursts are not separately tested for the stale path.
- The pinned integrity is the tarball identity. The npm `gitHead` does not resolve on GitHub, so no source commit is pinned for this package.
