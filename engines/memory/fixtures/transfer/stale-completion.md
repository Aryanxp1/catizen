# Stale completion transfer research

## Reviewed target: TanStack Query core

`@tanstack/query-core` 5.108.4 is an independently maintained TypeScript data-fetching cache by TanStack and contributors (MIT). It is not `swr`, the library the vaccine was derived from. Source commit: [`b76051ab6375cda69c97be5651f04d88c93145ee`](https://github.com/TanStack/query/tree/b76051ab6375cda69c97be5651f04d88c93145ee), the commit behind the `@tanstack/query-core@5.108.4` tag. The npm tarball integrity is `sha512-2Ks5dlLWz4eXJrthOyG0qW3SLt3xx0RrQmAmN0rnmogiaaOYuWiAe6HAm9KE2b2v8nig+vraNz8fsfZ6fF6zFg==`, pinned in `fixtures/transfer/stale-completion-target/package-lock.json`. npm also publishes a provenance attestation for this version.

**Decision: affirmative equivalent for discarding a superseded revalidation's completion.** In the 5.108.4 build (`build/modern/query.js`, lines 354–358), `Query.fetch` cancels a running fetch when it is asked to refetch with `cancelRefetch` and the query already has data. The cancelled fetch's later completion is then discarded instead of written to the cache. `QueryObserver.refetch` defaults to `cancelRefetch: true` (`build/modern/queryObserver.js`, lines 210 and 255–261). `InfiniteQueryObserver` extends `QueryObserver` without overriding `refetch`, so the default applies to infinite queries.

The vaccine contract is that, after two overlapping revalidations of one query key resolve newest-first, the older completion must not replace the newer per-page value. TanStack has no per-page cache key. For an infinite query, the page cache is the query's `pages` array, so `observePage` reads `pages[0]` of the infinite query's data.

**Precondition deviation (documented):** at `query.js:354–358`, when the query has no data, a second refetch returns the in-flight promise instead of superseding it. A replay that starts from an empty cache would therefore never overlap, and the vaccine's stale-completion path would not run. `adapter.mjs` seeds the page with `setQueryData(key, { pages: ["initial"], pageParams: [0] })` before any revalidation, in both the control and the experiment. `startPair` then asserts that the older fetch is running before it starts the newer one, and that two fetches exist before any resolution. If the overlap does not happen, the run is INCONCLUSIVE rather than PASS.

**Scope:** this establishes that a superseded infinite-query fetch cannot overwrite the newer first-page value once the newer refetch has cancelled it. It does not establish behavior for a fetch that is not cancelled, for `fetchInfiniteQuery` with `cancelRefetch: false`, or for pagination after supersession. The vaccine's exclusions still apply.

## Non-applicable controls

| Candidate and pin | Source-backed behavior | Decision |
| --- | --- | --- |
| [stale-while-revalidate-cache 3.4.2](https://github.com/jperasmus/stale-while-revalidate-cache) (MIT, tarball integrity `sha512-SZFJpZU77ce8+orZ25gEfx92wrcnX9yGi70xnp6FgOK/MGm8cvmu0ynMkWsiT3f9ZYs7E3JE6DHTTnNVgI43FQ==`) | `revalidateOnce` shares one in-flight promise for each cache key (`dist/index.js`, lines 752–767). A second revalidation of the same key therefore never starts a second upstream request, so there is no superseded completion to write. Its storage holds one value per key and exposes no per-page cache. | Non-applicable: overlapping completions cannot occur, so the vaccine's stale-completion path is not exercised. |
| [p-memoize 9.0.0](https://github.com/sindresorhus/p-memoize/tree/49be452fa90183f04d7225b0f46ddd25a915febf) (MIT) | `promiseCache` shares a pending promise per key (`dist/index.js`, around line 83), so concurrent same-key calls dedupe instead of overlapping. It has no revalidation step and no observable per-page cache. | Non-applicable: concurrent calls are deduplicated, so no older revalidation can complete after a newer one. |

No other package was promoted. This record covers the candidates above and is not an exhaustive survey of every JavaScript query or cache package.

## Isolated replay

`fixtures/transfer/stale-completion-target/adapter.mjs` binds the unchanged `fixtures/cases/swr-4355-stale-page/vaccine.json` operations (`startPair`, `startSingle`, `resolveNewer`, `resolveOlder`, `resolveFresh`, `observePage`) to `@tanstack/query-core` 5.108.4 through an `InfiniteQueryObserver`. Each `queryFn` call is a deferred that the vaccine resolves in a chosen order. The control is `ordinaryRevalidation` (one revalidation, resolved with `fresh`). The experiment is the overlapping pair, with the newer resolved with `fresh` first and the older resolved with `stale` second. The oracle expects `fresh`.

`Dockerfile` pins the runner base image as `catizen-runner:kickoff` and copies in only the locked package. Reproduce from the repository root:

```sh
npm ci --prefix fixtures/transfer/stale-completion-target --ignore-scripts --no-audit --no-fund
docker build --network none --build-arg RUNNER_IMAGE=catizen-runner:kickoff \
  -t catizen-stale-completion-transfer:5.108.4 fixtures/transfer/stale-completion-target
node fixtures/transfer/stale-completion-target/replay.ts
```

Recorded run, `docker image inspect` and `replay.ts` output (`fixtures/transfer/stale-completion-target/evidence.json`):

- Image ID: `sha256:31809f5da7a39cd91da9fbe6ca62cfcf07a58f02f56da3a2a83d171fbda6429c`, label `org.catizen.source.revision` = `b76051ab6375cda69c97be5651f04d88c93145ee`.
- Adapter digest: `sha256:ece912b5f52dc6214941291a85038ba2afe634d2a508a2fd28faafcbefa411eb`.
- Package lock digest: `sha256:56114be341a1ea77b92cdebf20118f72c8bfe255e005ef2e89636369ba8333d4`.
- Manifest digest (unchanged vaccine): `sha256:599fe0a62094420e1b7ba296e4601e0772243e1e2029cabdbef359428be38fdc`.
- Three isolated runs, all `PASS`, all with output digest `sha256:65a4d3aa900a1161635cf2c18f7147c6eeffcca0ccf4ecdb526e2e8cf3685e4f`. The control observed `fresh`. The experiment observed `fresh` after the older completion.

The replay was also rerun after a type-only change, and the output matched the recorded digests.

**Negative check (local, not isolated):** a copy of the 5.108.4 `build/modern` directory with the cancel call removed from `Query.fetch` (so both fetches stay live) returns `FAIL`, and the experiment observes `stale`. The oracle distinguishes a target that lets a superseded completion overwrite the newer value from one that does not. This is a local check on a modified copy, not an independent faulty target in the sandbox.

## Caveats

- The experiment passes because the library cancels the older fetch. The older `resolve` still runs in the adapter, and the cancelled fetch's rejection is handled inside the adapter (`.catch`), so the run does not depend on an unhandled rejection.
- The adapter waits 10 ms after each resolution, a macrotask boundary, so the library's timer-batched notifications have settled before `observePage` reads the cache. A write that lands after that window would not be seen, so the PASS covers only writes that settle within it.
- The SWR regression test starts with an empty cache. This transfer seeds one page, as described above, so it tests the same supersession rule through a different entry point.
- `gcTime: Infinity` is set, so the library schedules no garbage-collection timers and the container exits as soon as the output is written.
