# Verified repair: p-queue #241 queued abort

`repair.patch` is an independently written, one-file repair at the buggy revision
`3bd13ea130b105d8521e0ba4115a68671967200d`. It is not the upstream fix
(`a64b316`, which also removes aborted work that is already waiting in the queue). The repair is scoped to
the vaccine contract: `add()` rejects with `signal.reason` when the signal is already aborted, and does not enqueue
the work.

```sh
git clone https://github.com/sindresorhus/p-queue /tmp/p-queue-upstream
node fixtures/cases/p-queue-241-queued-abort/repair/verify-repair.ts /tmp/p-queue-upstream
```

The script requires the baseline image `catizen-p-queue:3bd13ea…` (built by the case's `qualify.ts`) and
`catizen-runner:kickoff`. `verifyReviewedRepair`:

1. checks the patch digest against the approval and that only approved production paths change (test and
   fixture paths cannot be approved);
2. applies the patch in a disposable Git worktree outside the fixture directory;
3. replays the frozen manifest and reviewed adapter three times on the baseline image (must `FAIL` identically)
   and three times on the repaired image (must `PASS` identically), with experiment networking disabled;
4. runs the target's existing checks: dependencies come from `suite-lock.json` with lifecycle scripts disabled,
   then the suite, `tsc --noEmit` and `xo` on the changed file run with `--network none`;
5. re-hashes the frozen manifest, adapter, patch and suite lock on disk and refuses the result if any changed.

`evidence.json` records the run from 2026-12-02: 3 × `FAIL` before, 3 × `PASS` after, 166/166 existing tests
passing, typecheck and lint passing, and only `source/index.ts` changed. Upstream ships no lockfile, so
`suite-lock.json` was resolved once on that date and reused for both the baseline and repaired suite runs; the
baseline suite also passed 166/166.

Scope caveat: the patch does not cancel work that is aborted *after* it is queued. That behavior is outside this
vaccine's contract and would need its own experiment.
