# Queue cancellation transfer research

## Reviewed target: Qyu

Qyu is an independently maintained TypeScript job queue (`qyu` 2.1.3, MIT). Pin: [`bb808810baa516a3b89bc62844d7611f0dc2c98e`](https://github.com/shtaif/Qyu/tree/bb808810baa516a3b89bc62844d7611f0dc2c98e).

**Decision: affirmative equivalent for queued per-job abort settlement.** A queued job accepts its own `AbortSignal`. At the pinned [`QyuBase.add` implementation](https://github.com/shtaif/Qyu/blob/bb808810baa516a3b89bc62844d7611f0dc2c98e/src/QyuBase.ts#L125-L174), an already-aborted signal rejects that job's promise with `signal.reason`; a later abort removes that job's promise from the queue and rejects it with the same reason. The [`upstream tests`](https://github.com/shtaif/Qyu/blob/bb808810baa516a3b89bc62844d7611f0dc2c98e/src/qyu.spec.ts#L321-L375) cover both pre-aborted and queued-then-aborted cases and assert that the job callback is not called.

The positive control in the queued-abort test occupies concurrency 1 with a delayed job, queues the cancellable job, aborts it before the slot opens, and awaits the first job. The tests were run against the pinned checkout with Node `v26.8.2` and npm `12.2.3`; all 39 tests in `src/qyu.spec.ts` passed. Reproduce from the Qyu repository at the pin:

```sh
npm install --include=dev --ignore-scripts --no-package-lock --no-audit --no-fund
npx ts-mocha -p ./tsconfig-tests.json src/qyu.spec.ts
```

The source commit is pinned; the test run used npm's resolution of the declared development dependency ranges, without generating a package lock.

**Scope:** this establishes queued-job cancellation and promise settlement only. It does not establish that arbitrary running work is forcibly stopped; Qyu documents running cancellation as cooperative. Qyu's signal listener behavior after a job starts was not qualified here.

## Non-applicable controls

| Candidate and pin | Source-backed behavior | Decision |
| --- | --- | --- |
| [Bottleneck](https://github.com/SGrondin/bottleneck/tree/b83528333ba4d27cf70b81cc2be12e09d7ff692f) | [`stop({dropWaitingJobs: true})`](https://github.com/SGrondin/bottleneck/blob/b83528333ba4d27cf70b81cc2be12e09d7ff692f/src/Bottleneck.coffee#L196-L216) drops all waiting/scheduled work and stops admission. The reviewed source exposes no per-job `AbortSignal` path. | Non-applicable: limiter-wide shutdown is not independent cancellation of one queued job. |
| [async-mutex](https://github.com/DirtyHairy/async-mutex/tree/b0bb4c5aa0e42eb5ffc8d9342e56bb6de1b95554) | [`Semaphore.cancel()`](https://github.com/DirtyHairy/async-mutex/blob/b0bb4c5aa0e42eb5ffc8d9342e56bb6de1b95554/src/Semaphore.ts#L82-L85) rejects every queued acquisition and clears the queue; `acquire()` accepts no signal or task handle. | Non-applicable: cancellation is shared across pending waiters and is a lock primitive, not per-task queue cancellation. |
| [async.queue](https://github.com/caolan/async/tree/3921e54bd0704157dbea238fdfcc0c3619abde1a) | [`remove(testFn)`](https://github.com/caolan/async/blob/3921e54bd0704157dbea238fdfcc0c3619abde1a/lib/internal/queue.js#L197-L199) removes matching queued nodes without settling their callbacks. With a blocked first worker, removing a second task left its `pushAsync()` promise pending at the next `setImmediate` turn in an ordinary local reproduction. | Not a positive transfer: it has selective removal, but no abort-signal contract or rejection/settlement for the removed task. The observed pending promise is a related failure mode, not proof of equivalent cancellation semantics. |
| p-map abort control | The previously reviewed abort behavior is map-wide. | Non-applicable control only: aborting the mapping does not prove cancellation and settlement for one queued task. |

No other event-driven queue was promoted: the reviewed `async.queue` removal API is event/callback-oriented, and the source does not define per-task cancellation settlement. This record covers the named controls above and is not an exhaustive survey of every JavaScript queue package.

## Isolated Qyu transfer replay

`fixtures/transfer/qyu/adapter.mjs` binds the unchanged p-queue vaccine operations directly to Qyu 2.1.3. The fixture's `package-lock.json` pins the npm tarball integrity; npm reports its `gitHead` as `bb808810baa516a3b89bc62844d7611f0dc2c98e`, matching the reviewed Qyu source commit above. `Dockerfile` pins the runner base image by ID and copies in only the locked Qyu package. The run itself uses `packages/runner/src/sandbox.ts`, which creates a read-only container with networking disabled.

Build the runner from the workspace lockfile, then replay from the repository root:

```sh
npm ci --include=dev --ignore-scripts
docker build -f packages/runner/Dockerfile -t catizen-runner:local .
npm ci --prefix fixtures/transfer/qyu --ignore-scripts --no-audit --no-fund
docker build --network none --build-arg RUNNER_IMAGE=catizen-runner:local \
  -t catizen-qyu-transfer:bb808810 fixtures/transfer/qyu
node fixtures/transfer/qyu/replay.ts
```

The runner verified the canonical digest of the unchanged source vaccine, `sha256:4dbf9a1dfd7d052879847de1fe12efa60111426d81f65b12ae7c92eedbb21476`. On 2026-12-02, the independently checked replay used image ID `sha256:359429a32b6562132895afab990dc8dd2494754882472899c6b9584f8b74482b`, adapter digest `sha256:a9389473af8ce91d282b72581e1397646c3dcd86709794e3b033db4e62322505`, and fixture lock digest `sha256:8c63f3246dfc01d84b2d2788317dd071e1478a85a2bc41a220980183a13d8375`. The ordinary queued-work control returned `control-queued-value`. The already-aborted job produced `AbortError` without running its callback. The output digest was `sha256:dc7baf1a426b203f79fefc0a99ad8b244912c3683432e8c6e5cdc11f4e949b9d`.

This is one local functional transfer replay. It demonstrates Qyu's matching queued-job settlement behavior under the vaccine contract; it is not a claim that all runtime cancellation behavior transfers.

## Generated Qyu binding

Use a local Qyu checkout containing the pinned commit and the same transfer image as above.

```sh
node packages/cli/src/cli.ts scan --vaccine fixtures/cases/p-queue-241-queued-abort/vaccine.json \
  --repo /path/to/Qyu --revision bb808810baa516a3b89bc62844d7611f0dc2c98e --binding --json
node fixtures/transfer/qyu/replay.ts --generated /path/to/Qyu
```

Scan cites the public Qyu export and both the pre-aborted and queued-then-aborted tests. It emits a typed binding plan with source hashes, target revision, vaccine digest, and a generated adapter for the reviewed Qyu package layout. The compiler reads the pinned snapshot and returns the artifact in memory. The replay stages it in the isolated runner, exercises the existing ordinary queued-work control, and checks the witness with the unchanged manifest and host verifier. The result shows passing transfer behavior at this revision. A new target layout or contract needs its own evidence rules and calibration.

Three isolated generated replays passed with adapter digest `sha256:ff125de4cc30da1f26065491ab270f63cd23fd4b266cab6a64c201d2a8812d27`. Each used the unchanged manifest digest above and produced the same output digest as the reviewed replay. Lexical and local SIE hybrid scans generated the same adapter.
