# Verified repair: SWR #4355 superseded page write

`repair.patch` is an independently written, one-file repair at the buggy revision
`9ed1240a4cf799e316a793c22c6800cc6482d389` (the parent of upstream fix PR #4357). It is not a copy of that PR.

The fix is confined to `src/infinite/index.ts`. Each page revalidation claims its page key when it starts. When the response arrives, it writes the page cache only if no newer revalidation of that page has started since. The aggregate-key handling is unchanged.

## Replay

Requires a local SWR clone containing `9ed1240a4cf799e316a793c22c6800cc6482d389`, Node 24+ (qualified on `v26.8.2`), `npm` 12, Linux user namespaces (`unshare -rn`), and network access for the locked `pnpm install`. The `pnpm` version is pinned to `10.33.0`.

```sh
node fixtures/cases/swr-4355-stale-page/repair/verify-repair.ts /path/to/swr
```

The script writes its JSON to stdout and to `evidence.json` in this directory. It does not use the Docker-based `verifyReviewedRepair` engine path used by p-queue; it is a standalone Jest verifier with the same frozen-input, patch-digest, and approved-path discipline.

## What it checks

1. Freezes `../vaccine.json`, `../replay.test.tsx`, and `repair.patch` by SHA-256 before and after the run, and asserts they are unchanged.
2. Requires the patch digest to equal `expectedPatchDigest`.
3. Baseline: an extracted worktree at the buggy revision (`git worktree add --detach`), dependencies installed from `pnpm-lock.yaml` with `--frozen-lockfile --ignore-scripts`, and the frozen `replay.test.tsx` copied to `test/stale-completion.replay.test.tsx`. Three attempts; each runs the control and regression tests in separate Jest processes.
4. Repaired: the same, after `git apply`. `git diff --name-only` must be a non-empty subset of `approvedPaths` (`src/infinite/index.ts`), and `git diff --check` must pass.
5. Target checks on the repaired worktree: `tsc --noEmit`, `oxlint` and `oxfmt --check` on the changed file, the infinite tests, then the full upstream Jest suite (e2e excluded by `jest.config.js`), run serially with `--runInBand`.
6. Each replay and check runs under `unshare -rn`, which exposes only loopback (checked via `/proc/net/dev` before the run).

Each attempt's `outputDigest` is SHA-256 over the executed control and regression assertion titles, statuses, and `Expected:`/`Received:` lines. Stack traces and temporary paths are excluded.

## Measured results

Recorded in `evidence.json` (run with the script above on this revision):

| Check | Result |
| --- | --- |
| Patch digest | `sha256:39b2b0b697d0ac59e262e77f14d50d26094c5b6ed20c93c3190346fac7943065` |
| `changedPaths` | `src/infinite/index.ts` |
| `../vaccine.json` | `sha256:b704251d77e08bdbe70dc906e56eae653f0bb62eb78d0b0f7a4affa87b5f596c` |
| `../replay.test.tsx` | `sha256:74442081b0c949fe66a07db4bca4028312f8ef8a8d2077beb798ff051cf3f16e` |
| Buggy, 3 attempts | control `PASS`, regression `FAIL` (`Received: "stale"`), digest `sha256:d37251b935b9548e0570503acc405afa81993f46b5390b2c3129a4474206ba9f` (identical ×3) |
| Repaired, 3 attempts | control `PASS`, regression `PASS`, digest `sha256:940f1bd3698347c6f3bbbd76d1723b2490ea5155b09334e32940be2013baf51b` (identical ×3) |
| `tsc --noEmit` | exit 0 |
| `oxlint` / `oxfmt --check` (changed file) | exit 0 / exit 0 |
| Infinite suites (`use-swr-infinite`, `use-swr-infinite-preload`) | 63 tests: 62 pass, 1 skipped, 2/2 suites |
| Full upstream suite (serial) | 402 tests: 397 pass, 5 skipped, 0 fail, 36/36 suites |

The root `npm run typecheck` in this repository also exits 0.

## Caveats

- **Parallel Jest is flaky on both trees.** Under default parallel workers, the full suite failed in 3 of 4 runs on the unpatched revision and in 3 of 5 runs on the patched revision. The failing files were `use-swr-subscription`, `use-swr-config-callbacks`, and `use-swr-local-mutation`, which use timing-based assertions. The same files fail on the unpatched tree, so this is not caused by the patch. The verifier runs the upstream suite serially, where the patched tree passed on every run.
- **Scope.** This repair does not address other infinite-hook races, sequential-mode pagination, unload, or RSC preload ownership. Those are excluded by `vaccine.json`.
- **Design trade-off.** If the newest revalidation of a page fails, the older response is also dropped, so the page keeps its previous value instead of the older one. Per-page-key claim entries are kept for the life of the cache, with no cleanup.
- **Not verified here.** The upstream fix (`475d81a`) is not compared against this patch. The buggy and repaired results come from this clone's Jest runs, and the Node/pnpm pins are the ones used in the existing `qualify.mjs` replay.
- **Shared clone.** The verifier adds and removes temporary worktrees in the upstream clone. The clone's working tree was clean before and after the run.
