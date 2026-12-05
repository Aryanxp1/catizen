# Network effect evaluation (NET-01..06)

Roadmap section 6 asks for the same repository to be benchmarked before and after other repositories join the network,
to establish whether collective learning actually happens. This harness does that with four temporary repositories
and a loopback sync server:

```sh
node fixtures/evaluation/network-effect/eval.mjs     # about 60 s; writes results.json
node --import ./scripts/test-isolated-home.mjs --test packages/mcp/test/network-effect.test.ts   # fast core assertions
```

- **origin** finds a stale-completion bug in a cache (a load that finishes after `invalidate()` repopulates the cache),
  reproduces it, fixes it, verifies the reproduction, and publishes the fix and its protection.
- **peer** has the same bug in a different codebase and filenames. It is measured before and after it enrolls.
- **exception** has a similar symptom but no explicit invalidation path, so its transfer is rejected.
- **healthy** is unrelated and is the false-positive control.

## Before and after

Measured by `results.json` (one run; the counts are deterministic, the timings are wall-clock on the harness machine).

| Measure | Before enrollment | After enrollment |
|---|---|---|
| Peer advisories for the origin fix | 0 | 1 (`LIKELY_APPLICABLE`, concurrency + caching) |
| Latent peer bug found by routine checks | no (guard has no protections, no discoveries) | yes, automatically, with no developer search |
| Runs to detection (of 60 CLI runs) | manual search with default operators: 52 | advisory-focused operators: 8 |
| Peer protection check on the latent bug | not run | `FAIL` before repair, `CACHED_PASS` after the identical check passes |
| Verified outcome recorded (NET-03) | 0 | 1; the origin sees `helpedCount` 1 after its next sync |
| Exception advisory and exploration | 0 | 1 advisory; exploration `NO_DISCOVERY` |
| Exception rejected transfers (NET-04) | 0 | 1 (`architectural_exception`); failure count 0; fix not retired |
| Exception applicability confidence | n/a | 0.86 before and after the rejection (unchanged, see below) |
| Healthy repo advisories from the network feed (FP) | 0 | 0 |
| Healthy repo matches in a 270-fix community corpus (FP) | n/a | 1 of 270 (0.37%), a `POSSIBLE` match, see below |
| Exploration runs repeated from the origin's ledger (NET-06) | 8 of 29 (27.6%) without the ledger | 0 of 29 with the ledger |
| Immunity graph (NET-05) | n/a | 16 nodes, 24 edges. Canonical `caching` family: 1 fix, 2 protections, 2 discoveries, 1 verified reuse, 1 rejected transfer |

Wall time is not the benefit here. The manual search and the automated check each took about 9.6 s on this machine,
because both run the same 60-run budget. The difference is that the automated path needed no developer search, and its
advisory-focused operators reached the same bug in 8 runs instead of 52.

## What the numbers say

- **Collective learning happens for this bug family.** The peer, which had no way to know about the bug, matched the
  origin's fix after one sync, ran a check that fails on its own code, repaired it, and recorded a verified outcome that
  flows back to the origin.
- **Rejections are non-destructive but did not move confidence here.** The exception repository's transfer was
  recorded with its reason and did not mark the fix broken. The applicability catizen_ops was already `NOT_APPLICABLE`
  before the report, and the match score and confidence did not change, because one verified success offsets one
  rejection. The penalty applies only when rejections outnumber verified outcomes. The unit test checks that path.
- **False positives are low, not zero.** The network feed produced no advisory for the healthy repository. Matching it
  against 270 community fixes produced one `POSSIBLE` match: an Express `res.send` fix. The healthy repository depends
  on `express`, and the match rests on that dependency plus two generic shared words, "request" and "response", with
  no behavior family. This is a precision weakness in `matchFixToRepository` that the harness reports and does not
  tune away.
- **Ledger redundancy is real but depends on identical seeds.** With the same seed and the same operation vocabulary,
  the peer repeated 8 of its 29 exploration runs; with the origin's ledger it repeated none.

## Caveats

- **One bug family, one origin, one peer, one seed.** This shows the effect exists on one realistic case; it is not a
  rate estimate.
- **The sync server is a loopback mock.** It uses the real `apps/api` fix-sync parsers and the exploration-ledger
  contract, but stores data in memory. The real API routes were not run against PostgreSQL in this harness.
- **Immunity state is not pushed.** The network carries fix events, outcomes, transfer reports and the exploration
  ledger. Each repository keeps and re-verifies its own protections locally.
- **Repair patches are scripted.** The harness writes the generation-guard repair with the peer's names. The check that
  gates it is the discovered regression test, which fails 2 of 2 times on the buggy code and passes 3 of 3 times on the
  repaired code.
- **Ledger key.** The two repositories are different codebases, so they share a ledger through a declared contract id
  (`scenarioKey(..., contract)`). The `catizen discover --coordinate` CLI does not expose `--contract` yet.
- **Latency is machine-dependent.** Counts, catizen_opss and redundancy are deterministic. Two runs produced identical
  output apart from timings.
