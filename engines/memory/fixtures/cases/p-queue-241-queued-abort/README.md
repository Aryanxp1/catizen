# p-queue #241: queued abort promise settlement

This case checks the ordinary concurrency behavior reported in [upstream issue #241](https://github.com/sindresorhus/p-queue/issues/241). With concurrency set to one, an unresolved first task occupies the slot. A second task is added with an `AbortSignal` that is already aborted. Its returned promise must reject with `AbortError` and the task must not run.

The positive control first proves that normal work queued behind a running task completes after the slot is released. The regression oracle observes the result at the next `setImmediate` turn, so a never-settling promise cannot hang the replay.

## Pins

- Buggy revision: `3bd13ea130b105d8521e0ba4115a68671967200d`
- Fix revision: `a64b31663680f975571b6d7003b4dec86012c536` (parent is the buggy revision)
- Upstream repository: <https://github.com/sindresorhus/p-queue>
- Upstream license: MIT; see the pinned upstream `license` file. Attribution remains with Sindre Sorhus.
- Node.js: 20 or newer; replayed here with Node `v26.8.2`.

## Replay

The preferred replay runs the same Catizen manifest and reviewed adapter against both source revisions in separate network-disabled containers. The fixture locks its compiler and runtime dependencies. From the Catizen root with a local p-queue Git clone containing both revisions, run:

```sh
npm ci --include=dev --ignore-scripts
docker build -f packages/runner/Dockerfile -t catizen-runner:kickoff .
node fixtures/cases/p-queue-241-queued-abort/qualify.ts /path/to/p-queue
```

Each revision runs three times. The JSON lines include the checked revision, lock digest, image ID, adapter and manifest digests, assertion, and control trace. The buggy result is `FAIL` with an observed value of `pending`. The repaired upstream revision is `PASS` with an observed value of `AbortError`. These are two revisions of the same source repository.

To repeat the check using the two images from your own earlier run, pass `--reuse-images` in place of the Git clone path. Reuse is for a replay of locally built images with the same subject lockfile.

### CLI qualification through the independent target

After building the two source images and the [Qyu transfer image](../../transfer/queue-cancellation.md#isolated-qyu-transfer-replay), generate a plan from those local images and fixtures. Review its artifact digests and applicability citations before running it.

```sh
mkdir -p .catizen/runs
node fixtures/cases/p-queue-241-queued-abort/qualification-plan.ts > .catizen/runs/queue-qualification-plan.json
npm exec --offline -- catizen qualify fixtures/cases/p-queue-241-queued-abort/vaccine.json \
  --plan .catizen/runs/queue-qualification-plan.json > .catizen/runs/queue-qualification.json
```

The CLI retains the highest level earned when a later stage fails. Level 1 requires three matching buggy-revision failures with passing controls. Level 2 also requires three matching corrected-revision passes. Level 3 adds three matching runs against the independent target, with valid controls. The plan can omit later stages to request a narrower check.

### Standalone upstream replay

From an isolated checkout of either pinned revision, install the pinned runtime dependencies without running package scripts, then execute the replay with a pinned `tsx` runner:

```sh
npm install --no-save --ignore-scripts --no-audit --no-fund --package-lock=false --omit=dev eventemitter3@5.0.1 p-timeout@7.0.0
npm exec --yes --package=tsx@4.20.5 -- tsx /path/to/replay.mjs "$PWD"
```

The fixture intentionally runs the same source-level adapter against both revisions. On the buggy revision, the replay exits nonzero with an assertion showing `pending`; on the fixed revision it prints `{"control":"PASS","regression":"AbortError","taskRan":false}` and exits zero. No upstream package scripts are used.

## Verification recorded

Commands above were run against isolated detached checkouts of the exact pinned SHAs using Node `v26.8.2` and npm `12.2.3`. The runtime dependency install succeeded on both. The buggy replay exited `1` with actual `pending` versus expected `AbortError`; the fixed replay exited `0` with the expected JSON line. Node emitted a TSX deprecation warning (`module.register()`); it did not affect either result. `npm exec` uses `--yes` to fetch the exact runner version; npm may resolve the runner's transitive dependencies at execution time.
