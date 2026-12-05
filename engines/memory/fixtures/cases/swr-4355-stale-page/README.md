# SWR #4355: superseded page cache write

This ordinary concurrency case reproduces [upstream issue #4355](https://github.com/vercel/swr/issues/4355). Two revalidations of one `useSWRInfinite` key overlap. The newer request resolves first with `fresh`; the older request resolves last with `stale`. SWR's aggregate key keeps `fresh`, but before the fix the independent per-page cache is overwritten with `stale`.

The control resolves one ordinary revalidation and checks that both aggregate and page caches contain the returned value. The regression test uses deferred promises and inspects both caches after the older request settles.

## Pins

- Upstream repository: <https://github.com/vercel/swr>
- Issue: <https://github.com/vercel/swr/issues/4355>
- Linked fix: <https://github.com/vercel/swr/pull/4357>
- Buggy revision: `9ed1240a4cf799e316a793c22c6800cc6482d389` (the exact parent of the fix commit)
- Fixed revision: `475d81a5c339e1d32870fb3106569cb6c315a4ba`
- Upstream license: MIT (`LICENSE` at both pinned revisions)
- Runtime: Node.js 24 or newer; qualified here with Node `v26.8.2` and npm `12.2.3`
- Test setup: upstream `pnpm-lock.yaml` at each revision, pnpm `10.33.0`, Jest/jsdom, and the fixture's deferred-promise test copied into the disposable source checkout

The public issue reports the behavior on SWR 2.5.1 (and 2.3.8). This replay pins the directly linked fix's exact parent (`2.6.0-beta.0`) so the historical pair differs only by the reviewed fix commit. The fix is an open PR at the time this fixture was prepared, rather than a merged release.

## Replay

With a local SWR Git clone containing both pinned revisions:

```sh
git -C /path/to/swr fetch --no-tags origin 475d81a5c339e1d32870fb3106569cb6c315a4ba
node fixtures/cases/swr-4355-stale-page/qualify.mjs /path/to/swr
```

Fetch the proposed fix explicitly because a default clone may lack the PR commit. The qualifier extracts each pinned commit into a fresh temporary directory, installs the upstream lockfile's dependencies with lifecycle scripts disabled, copies in the reviewed fixture test, and runs the control and regression separately. It checks the regression failure on the buggy revision and requires it to pass on the fix.

Expected results:

- Buggy revision: control PASS; regression FAIL with page cache `stale` instead of `fresh`.
- Fixed revision: control PASS; regression PASS with both caches equal to `fresh`.

The stale-completion variant of this report is the page-cache mismatch from issue #4355. Sequential-mode continuation and the separately mentioned cache-clear and RSC-preload cases are outside this fixture's oracle.

## Verification recorded

Ran the command above with Node `v26.8.2`, npm `12.2.3`, pnpm `10.33.0`, and Docker `29.10.1` available. On `9ed1240a4cf799e316a793c22c6800cc6482d389`, the ordinary control exited `0`; the regression exited `1` with expected `fresh`, received `stale`. On `475d81a5c339e1d32870fb3106569cb6c315a4ba`, both the control and regression exited `0`. The dependency install used the exact upstream lockfile at each revision and `--ignore-scripts`.
