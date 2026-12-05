# Bounded evolution: p-queue #241

`vaccine-0.2.0.json` is the 0.1.0 vaccine with three declared mutation families (`reorder` ×4, `vary_input` ×1,
`insert_rejection` ×1). Its contract, oracle, controls, operations, limits and provenance are unchanged. Declaring
mutations changes the digest, so 0.2.0 is a distinct version; it carries no qualification of its own beyond the
baseline replay recorded here. `reviewed.json` is the exact reviewed applicability and mutation assumptions that
`evolveExperiment` requires to match the declarations.

```sh
node fixtures/cases/p-queue-241-queued-abort/evolution/evolve.ts > evidence.json
```

Every candidate runs through `runIsolated` with the reviewed adapter and experiment networking disabled. `target`
is the buggy image `catizen-p-queue:3bd13ea…` and `corrected` is the upstream fixed image
`catizen-p-queue:a64b316…`; both labels are checked against the pinned revisions.

## Result (2026-12-02)

`NO_DISCOVERY`, six candidates (cap 12), 17 sandbox replays, 52 s wall time.

| Candidate | Schedule change | Outcome |
| --- | --- | --- |
| reorder 1↔2 | enqueue the aborted task before the queue is occupied | `no_violation`: the buggy target rejects with `AbortError` |
| reorder 2↔3, 3↔4, 4↔5 | move `settle` / `observe` / `release` | duplicate witness: 3× `FAIL` observing `pending`, the parent's behavior |
| vary_input `add(false)` | ordinary, non-aborted work | duplicate witness: observes `pending` |
| insert_rejection `addAgain` | a second already-aborted add | duplicate witness: observes `pending` |

Witness signatures hash the oracle and the observed assertion (`actual`/`expected`) or the failure reason, not the
schedule. A different schedule that makes the oracle observe the same wrong value is therefore the same witness,
and it is not replayed against the corrected revision or offered as a derivative. No distinct reproducible failure
exists inside these declared mutations, so nothing is offered for publication.
