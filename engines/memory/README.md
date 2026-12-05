**Workflow** — An engineer hits a bug, searches for a prior fix, and verifies the resolution in the current repository.

**Input** — The observed failure, relevant context, and a local regression check.

**Action** — Reuse an applicable fix or save a newly verified resolution for the next agent. Maintainers can also build, transfer, and distribute pinned regression experiments.

**Proof** — Two production CLI-to-MCP runs verified cross-machine reuse. Pinned replays establish the behavior of the historical cases, and the benchmarks below report retrieval quality and time to a verified fix.

# Catizen

Catizen gives coding agents a shared memory of bug fixes. Connect Claude Code, Codex, or Cursor, then let the agent look up a failure before changing code. The shared record contains the symptom, context, resolution, and the check that passed. A teammate can use that record to investigate or adapt the fix in another repository.

The goal is to reduce **time to a verified fix** when a bug recurs. Cross-machine reuse works in production. With adaptive L0–L3 retrieval, root-cause applicability filtering, compact top-1 repair artifacts, and optional feedback, paired Codex runs across the three pinned open-source repositories cut total wall time by **24.2%** (`312.7 s` vs `412.5 s`) and total tokens by **23.9%** (`1.40M` vs `1.84M`, median **19.7% fewer**), while eliminating all distractor false positives (**0/12**) on the 600-fix benchmark.

[Website](https://catizen.local/) · [Community fix library](https://catizen.local/fixes) · [npm package](https://www.npmjs.com/package/catizen)

## Quickstart

Use Node.js **24.23+ in the 24.x series** or **26.x**. Run these commands inside the repository you want to connect.

```sh
npm install -g catizen
catizen auth login
catizen init --mcp
catizen doctor --mcp
```

Sign in or create a workspace in the browser, then pick the workspace for this CLI session. The hosted flow uses browser device login and needs no manually copied API key. Use `catizen auth status` to check your session and `catizen auth logout` to revoke it. For a terminal without a browser, use `catizen auth login --no-browser` and open the displayed URL yourself.

`init --mcp` configures Claude Code, Codex, and Cursor by default. Use `--client claude`, `--client codex`, or `--client cursor` to configure one. For Claude Code, add `--hooks` to enable optional reminders around bug prompts and test commands. Reload the repository in your agent, trust the project configuration, and make sure `catizen` is on the agent's `PATH`. [MCP setup and troubleshooting](packages/mcp/README.md#quickstart-browser-sign-in-no-api-keys-needed)

## How agents reuse fixes

1. **Search.** The agent calls `search_fixes` with a symptom and/or `rawError` trace (with optional `repoPath` for automatic environment and stack-frame extraction). A local-first L0–L3 pipeline checks exact normalized fingerprints (L0), combines SQLite FTS5 with in-memory cached dense vectors (L1/L2), runs root-cause applicability and contradiction checks on the shortlist, and adaptively invokes reranking (L3) only when top-1 confidence is ambiguous. High-confidence matches return a single compact `APPLY_AND_VERIFY` repair artifact; lookup timeouts fall back cleanly without blocking the agent.
2. **Verify.** The agent adapts the candidate to the current repository and runs a local regression check. Feedback via `report_fix_outcome` is optional and only needed when a suggested fix fails or causes issues, avoiding extra post-verification turns on successful reuse.
3. **Save.** When a new resolution passes its check, the agent calls `save_fix`. The store deduplicates repeated saves and keeps sync non-blocking on local hits. Use `list_fixes` to inspect records and `retire_fix` to remove outdated fixes from recommendations.

The MCP server runs over stdio. A local SQLite store holds fix records and cached vectors, backed by an adaptive routing engine, deterministic repair templates, and a persistent per-repository adapter cache. Hosted sync exchanges saved fixes, feedback, and retirements as organization-scoped events backed by PostgreSQL, with `Server-Timing` instrumentation and bounded LRU caching on the SIE proxy. The agent can continue debugging if lookup is unavailable. [MCP tools, local SIE, and team sync](packages/mcp/README.md)

### Workspaces and the public library

| Workspace | Default sharing |
| --- | --- |
| Personal | Eligible fixes are shared to the public community library. An admin can turn sharing off in Account. |
| Team | Fixes are private to the organization. An admin can opt in to community sharing. |

The public library had **270 open-source fixes from 59 repositories** in the December 5, 2026 snapshot. It is searchable and filterable. The site reads the library count dynamically and shows account and agent setup links after sign-in. Two internal test entries were removed from the public library before that snapshot.

The community filter rejects summaries with detected secrets, email addresses, home paths, internal hostnames, prompt-injection directives, or malicious shell/exfiltration commands. Keep those details and raw logs out of saved summaries. Eligible submissions are published automatically when sharing is enabled. [Browse the community library](https://catizen.local/fixes)

## Production verification

The production test installed **`catizen@0.2.0`** fresh from npm and used separate client environments in a throwaway Team workspace. **All 26 steps passed on two consecutive runs**, each taking about 55–57 seconds. [Production test script](scripts/e2e-live.mjs)

| Check | Observed result |
| --- | --- |
| Browser device login and setup | Both clients signed in through the device flow, with approvals issued through the API. The auth file had mode `0600`. MCP and hook setup passed, and `doctor` reported `ok`. |
| Find a known community fix | The Axios negative-timeout fix ranked first in 6.9–9.3 s. |
| Search for a new failure and save its verified fix | Search returned `NO_MATCH` in 0.8–0.9 s. Save took 0.9–1.3 s. |
| Reuse the saved fix on a second client | The second client found it using different wording in 9.6–11.7 s. |
| Feedback, deduplication, and retirement | Feedback was recorded, a repeated save returned `ALREADY_SAVED`, and a retired fix disappeared from search. |
| Session and sharing boundaries | Unauthenticated requests and the revoked CLI token returned HTTP 401. The Team workspace left the public library count unchanged. |

The script logs out its sessions and retires its test fixes. Each run leaves a throwaway account on production and needs access to npm and the hosted services.

```sh
node scripts/e2e-live.mjs
```

The disposable-PostgreSQL integration suite covers Personal and Team defaults, admin-only sharing controls, organization isolation, scoped tokens and revocation, the device-code lifecycle, SIE proxy `Server-Timing` and LRU caching, community contribution safety checks, and input size/JSON handling. [Sharing and isolation test](apps/api/test/e2e-sharing-isolation.test.ts) · [Marketplace account tests](apps/marketplace/test/account.test.ts)

## Current benchmark results

### Time to a verified fix (post-upgrade, real repositories)

After adding local-first L0–L3 adaptive retrieval, in-memory vector caching, shortlist applicability/contradiction filtering, compact top-1 `APPLY_AND_VERIFY` responses, and optional outcome reporting, we re-ran paired **Codex CLI (`gpt-6.2-sol`, low reasoning effort)** benchmarks across all three pinned open-source repositories (`n = 1` per case × arm, local SIE, commit `2363935`). Each run started from a fresh repo snapshot and had to pass both the full upstream test suite and the hidden regression check.

| Repository | Arm A (Codex alone) Wall Time | Arm B (Catizen) Wall Time | Wall Time Savings | Arm A Total / Uncached Tokens | Arm B Total / Uncached Tokens | Total Token Savings |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `sindresorhus/p-queue` (`#241`) | 118.2 s | 120.5 s | -1.9% | 396,222 / 15,038 | 499,454 / 34,942 | -26.1% |
| `mcollina/async-cache-dedupe` (`#164`) | 121.3 s | **66.8 s** | **+45.0%** | 621,701 / 33,925 | **322,001** / 35,921 | **+48.2%** |
| `vercel/swr` (`#4355`) | 173.0 s | **125.4 s** | **+27.5%** | 823,561 / 70,665 | **579,447 / 26,871** | **+29.6%** (**+62.0%** uncached) |
| **Aggregate (sum across 3 repos)** | **412.5 s** | **312.7 s** | **+24.2%** | **1,841,484 / 119,628** | **1,400,902 / 97,734** | **+23.9%** (**+18.3%** uncached) |
| **Aggregate (median)** | **121.3 s** | **120.5 s** | **+0.7%** | **621,701 / 33,925** | **499,454 / 34,942** | **+19.7%** |

All **6/6** runs passed both existing tests and hidden regressions. Arm B achieved **100% retrieval accuracy (3/3 right fix)** with exactly **1 MCP call per repository** (`search=100%`, `right=100%`, `outcome=0%`, `save=0%`), flipping median total token usage on real repositories from **+18% overhead** in the pre-upgrade pilot to **19.7% savings** (**23.9% fewer total tokens** and **24.2% less wall time** across the three repositories). Because `n = 1` per case × arm, single-run variance (such as `p-queue` running 19 commands in Arm B vs 8 in Arm A) remains a confounder; multi-rep runs are the next step. [Upgraded Codex report](fixtures/evaluation/savings/CODEX_UPGRADED_REPORT.md) · [Upgraded Codex data](fixtures/evaluation/savings/codex-upgraded-results.json)

#### Earlier pre-upgrade pilot baseline

The earlier December 5, 2026 pilot (before adaptive reranking, compact top-1 responses, and optional feedback) ran four workflows (`A`, `B`, `C`, `C2`) across seven bugs (three real repositories + four small reproductions) on Codex (`gpt-6.2-sol`, low effort) and a 20-run Claude Code Haiku pilot on two small reproductions. In that baseline, mandatory outcome reporting and unoptimized reranking caused higher median wall time (`45.0 s` vs `38.6 s` on Codex) and `+18%` more total tokens on the three real repositories. [Baseline Codex report](fixtures/evaluation/savings/CODEX_REPORT.md) · [Baseline Codex data](fixtures/evaluation/savings/codex-results.json) · [Claude report](fixtures/evaluation/savings/REPORT.md) · [Claude data](fixtures/evaluation/savings/results.json) · [Benchmark runner](scripts/bench-savings.mjs)

### Where lookup time goes

- **Adaptive L0–L3 lookup.** Exact normalized symptom hits resolve at L0 without remote inference; confident L1/L2 dense+FTS5 hits skip L3 cross-encoder reranking automatically (e.g., `p-queue` matched at similarity `0.845` with `rerankScore: null`), and ambiguous shortlists cap reranking at the top 5 candidates after applicability filtering.
- **Hosted SIE proxy instrumentation & caching.** `apps/api/src/sie-proxy.ts` and the `/api/v1/fixes` route emit `Server-Timing` (`auth`, `db`, `sie`, `cache`, `total`, and `body` on SIE proxy responses) and Prometheus duration counters. Identical cacheable `encode`/`score` requests share one in-flight upstream call, and 200 responses up to 256 KiB are kept in a bounded 1,000-entry, 15-minute LRU cache (`x-catizen-sie-cache: HIT|MISS|BYPASS`; disable with `CATIZEN_SIE_CACHE=0`).
- **Non-blocking local hits & optional feedback.** Local hits return immediately while team sync runs in the background, lookup timeouts fall back cleanly (`CONTINUE_WITHOUT_CATIZEN`), and skipping `report_fix_outcome` on successful reuse eliminated the extra post-verification turn observed in the pre-upgrade pilot.

### Retrieval quality

- **600-fix search benchmark (post-upgrade).** With shortlist root-cause applicability/contradiction filtering and adaptive L3 reranking (commit `2363935`), hybrid retrieval achieved **24/24 (1.00) Recall@1 / Recall@3 / MRR** and **0/12 (0.0%) distractor false positives** — eliminating all **5/12 (41.7%)** same-domain near-miss false positives from the baseline — while cutting warm hybrid p50 from **408.8 ms to 304.6 ms** and warm p95 from **1742.0 ms to 431.8 ms** (**4.0× faster**). Warm dense-only ran at **60.9 ms p50 / 97.7 ms p95** with **2/12** false positives (down from 7/12). [Scale benchmark and full results](fixtures/evaluation/fix-memory/README.md)
- **Repository retrieval ablation.** Across four frozen repository pairs, including held-out Qyu, the reported chunk-level recall@5 and MRR were `0/4` and `0.092` for lexical search, `1/4` and `0.178` for dense search without reranking, and `2/4` and `0.263` for full SIE retrieval. The full arm took 8.5 s warm across all four pairs. [Ablation results](fixtures/evaluation/retrieval/README.md)
- **Three-way file ranking.** Lexical search reached MRR `0.254` and recall@5 `3/4`. Full SIE reached MRR `0.327` and recall@5 `3/4` at 2.2 s warm per pair with zero frontier calls. The frontier-only agent scored MRR `1.000` on named public repositories and `0.350` on the anonymized control. [Comparison results](fixtures/evaluation/comparison/README.md)

### Agent A/B and protection checks

Agent benchmarks are in [`fixtures/evaluation/agent/`](fixtures/evaluation/agent/README.md). The fixtures are small and self-contained, with hidden tests, so they measure pass rate and guard behavior more than cost at scale.

- **Codex A/B, Round 6, lean MCP** (36 trials, `results-patched-r6.json`; `gpt-6.2-sol`, low effort, three repeats per scenario). Arm B was set up on the lean profile (`catizen mcp --lean`, which exposes three coding-agent tools, `search_fixes`, `save_fix`, and `check_protected_changes`, and returns each result once as text, without duplicate `structuredContent`; the results JSON does not record the flag itself). Hidden-test pass: Catizen **18/18 (100%)** vs plain Codex **17/18 (94.4%)**. Known-fix and protected searches returned the expected fix **12/12**. The six unseen hard-negative searches returned no candidates, with **0 false-guidance incidents**. Nine deterministic patch previews were returned, and **3/3** forced post-score regressions were caught by `guard` in 780–872 ms. Median token overhead fell to **+4,030** (IQR −336 to +21,906) from +38,601 in Round 5, about 90% lower. **No wall-time win is shown:** the paired Catizen−plain median is **−0.99 s** (IQR −3.44 to +3.50 s, which spans zero). Catizen still used more total tokens (**+12.2%** summed across trials; more in 13 of 18 pairs) and a slightly higher estimated list-price cost (paired median +$0.0008). Fixtures are small (2–3 files), and n = 18 per arm.
- **Codex A/B, Round 5** (36 trials, `results-patched-r5.json`; `gpt-6.2-sol`, low effort, three repeats per scenario). Hidden-test pass: Catizen **18/18 (100%)** vs plain Codex **17/18 (94.4%)**. Known-fix and protected searches returned the expected fix **12/12**. The six unseen hard-negative searches returned no candidates, with **0 false-guidance incidents**. Nine deterministic patch previews were returned, and **3/3** forced post-score regressions were caught by `guard` in 787–911 ms. **No wall-time win is shown:** the paired Catizen−plain median is **+1.90 s** (IQR −5.69 to +6.60 s, which spans zero). Catizen also used more tokens (paired median +38,601) and more estimated cost on these fixtures. Larger repositories were not measured.
- **Live Claude Haiku, four arms** (48 trials, `results-6arm-claude.json`; six scenarios × two reps per arm). Hidden pass: plain 10/12, web search 10/12, Catizen 9/12, Catizen + web fallback 9/12. That is too few trials to rank the arms. **The web-search arms were not exercised:** the web-search and fallback arms made **0** `WebSearch`/`WebFetch` calls, and Haiku often skipped `search_fixes` (Catizen returned the expected fix in 5/8 known and protected trials, and the fallback arm in 3/8). Unseen searches returned no candidates. Every other arm used more tokens than plain Claude (paired medians +54k to +61k).
- **0-token repeated check** (`results-repeated-check.json`). On a protected fixture with a lock file, a warm `catizen guard` reuses cached passes (`CACHED_PASS`) with **0 frontier tokens**. Model endpoints pointed at a closed port and API keys were removed, so exit 0 on every rerun shows no response was needed. The warm median was **452 ms** (range 404–463 ms) against **2,350 ms** cold. A forced regression was caught (exit 1, `FAIL`, 2,442 ms) and the source was restored. **The committed run missed its under-400 ms warm target.** The machine was under load (load average about 14 on 16 cores), so these timings are noisy.

### Library qualification

`data/library-qualification.json` records replay results for **96** library fixes across Node.js, Python, and Go. **71 qualify:** Node.js **37/38**, Python **12/16**, Go **22/42**. A fix qualifies when its regression test fails on the parent revision and passes on the fixed one, all inside a `--network none` container. This covers the records in that file, not every fix in the public library. The 25 non-qualifying results are reported rather than counted:

- **Environment failures (15):** Go 13, Python 1, Node.js 1.
- **Test timeouts (2, Go)** and **no regression test (2, Go)**.
- **`FIXED_FAILS` (4: Go 2, Python 2):** the regression test still fails after the fix.
- **`NOT_REPRODUCED` (2: Go 1, Python 1):** the test passes on the parent revision, so the fix's behavior is not demonstrated.

### Network effect

[`fixtures/evaluation/network-effect/`](fixtures/evaluation/network-effect/README.md) checks whether a verified fix propagates to another repository. It covers one bug family, one origin, one peer, and one seed. It shows that the effect exists for this case, but it is not a rate estimate.

- A peer that had never seen the bug received an advisory for the origin's fix after one sync. Its routine checks found the latent bug without a developer search. Advisory-focused exploration reached it in **8** runs, while a manual search with default operators needed **52** of 60. Its protection check went from `FAIL` before repair to `CACHED_PASS` after.
- The verified outcome flowed back to the origin (`helpedCount` 1).
- A repository with a similar symptom but no invalidation path had its transfer rejected with a recorded reason, and the fix was not retired. Its applicability confidence stayed at 0.86.
- The healthy control received no network advisories. One of 270 community fixes (0.37%) matched it as `POSSIBLE`, a known precision weakness in `matchFixToRepository`.
- The sync server is an in-memory loopback mock, not the PostgreSQL-backed API, and repair patches are scripted. Wall time is not the benefit: both paths took about 9.6 s.

## Repair, protect, and discover

Fix memory answers "has this bug been solved before?". The commands below keep it solved, catch it before it ships, and find variants nobody has reported yet. All repository state lives in `.catizen/` (commit `immunity.lock.json`; caches and snapshots are git-ignored).

- **Repair with rollback.** `prepare_repair` snapshots the target files, optionally reproduces the failure first (and refuses if the check already passes), and returns the execution path, template guidance, earlier failed attempts, and the callers and protections a change can affect. `verify_repair` runs the regression command argv-only with secrets stripped and test files guarded against modification, rolls back on request, and asks for explicit approval before commits to shared branches. A pass caches the verified adapter, reports an evidence-backed outcome, and records a protection. `rollback_repair` restores the snapshot.
- **Deterministic repair templates.** `packages/mcp/src/repair-templates.ts` holds eight versioned (`1.0.0`) templates for recurring failure shapes: invalid or negative HTTP timeouts, SSE CR/LF injection in `retry`, string `"false"` options coerced to `true`, prototype-key assignment, concurrent duplicate async work, queued work that ignores `AbortSignal`, leaked timers and listeners, and retry loops that continue after success. A template applies only when its precondition matches and marks the patched file with its id and version. The patch still has to pass the regression check.
- **Repository immune memory.** Each protection pins a command, the files it watches, the environment hash, and its last evidence. Evidence hashes each watched file together with everything it imports, so unchanged code reuses cached passes at zero cost and a changed helper re-runs every protection that depends on it. `catizen immunity push|pull` shares verified state across devices; pulled commands stay unresolved until `catizen immunity approve <digest>`.
- **Preemptive checks.** `preflight_change` (or `catizen preflight --task "..."`) returns concise constraints from known failures before code is written, filtered to the repository's language. `catizen guard` re-runs affected protections with exit codes 0 pass, 1 regression, 2 inconclusive, 3 invalid lock. `catizen init --mcp --hooks` adds Claude Code preflight and post-edit guard hooks; `catizen init --ci` writes a least-privilege GitHub Actions gate to make a required status check.
- **Failure discovery.** `catizen discover --scenario .catizen/scenarios/<name>.mjs` explores timing, interleaving, latency inversion, cancellation, rejection, retry bursts, duplication and state transitions over the repository's own code in an isolated child process, guided by V8 coverage. Confirmed violations are minimized, emitted as standalone `node:test` files, and qualified against `--corrected <checkout>` before they become publishable derivatives. `--protect` registers them with `guard`; `--coordinate` shares the explored schedule ledger with teammates. [Fixture](fixtures/discovery/stale-cache/target/.catizen/scenarios/cache.scenario.mjs)
- **Collective learning.** `catizen propagate --enable` opts a repository in; later runs match newly synced fixes against its language, dependencies, behavior and identifiers, and `--run` re-executes what they touch. `report_fix_outcome` records `not_applicable` transfers with a reason, which refines applicability without counting as a defect. `catizen graph` (or MCP `immunity_graph`) links failure families to fixes, verified reuse, protections and discoveries.
- **Library quality.** `catizen library stats` reports corpus coverage and gaps. `catizen library qualify --id <fixId>` replays the fix commit's regression tests on the parent and fixed revisions in a Docker container with `--network none` and records whether the fix reproduces. Node.js, Python, and Go are supported. Dependencies are prefetched on a bridge network first, then replayed offline. Results are summarized under [Library qualification](#library-qualification).

## Portable regression experiments

Catizen began as an Infer-a-Thon Track 2 project. It calls a portable regression experiment a *vaccine*. The manifest pins expected behavior, prerequisites, test steps, and pass criteria. A reviewed adapter connects those steps to a repository. The examples focus on JavaScript and TypeScript behavior in Node.js.

| Historical case | Verified repair | Independent transfer |
| --- | --- | --- |
| [p-queue #241 · queued cancellation](fixtures/cases/p-queue-241-queued-abort/README.md) | One-file repair passed the frozen check and all 166 upstream tests. Six bounded evolution variants produced `NO_DISCOVERY`. [Repair](fixtures/cases/p-queue-241-queued-abort/repair/README.md) · [Evolution](fixtures/cases/p-queue-241-queued-abort/evolution/README.md) | [Qyu](fixtures/transfer/queue-cancellation.md#isolated-qyu-transfer-replay), three passing runs, Level 3 qualification |
| [SWR #4355 · stale page completion](fixtures/cases/swr-4355-stale-page/README.md) | One-file repair went from three failures to three passes, with 397/397 non-skipped upstream tests passing serially in a network-isolated run. [Repair](fixtures/cases/swr-4355-stale-page/repair/README.md) | [TanStack Query](fixtures/transfer/stale-completion.md), three passing runs |
| [async-cache-dedupe #164 · duplicate background refresh](fixtures/cases/async-deduplication/README.md) | One-file repair went from three failures to three passes under `verifyReviewedRepair`, with 103/103 offline upstream tests passing. [Repair](fixtures/cases/async-deduplication/repair/README.md) | [stale-while-revalidate-cache](fixtures/transfer/async-deduplication.md), three passing runs |

- **Import.** `catizen import <github-issue-or-pr-url> --draft` emits a private proposal with source citations, revision pins, changed-file evidence, and review gaps. `--extract` adds SIE-backed source spans when configured. The queued-abort template proposes a schedule. Review it and provide an adapter and replay plan before qualification.
- **Scan.** `catizen scan --vaccine <manifest.json> --repo <path>` ranks evidence from a pinned local revision. `--sie` adds dense retrieval and reranking. For the supported queued-abort contract, `--binding --json` emits the typed plan and generated Qyu adapter. Applicability remains unknown for unsupported contracts or source shapes. [Generated Qyu replay](fixtures/transfer/queue-cancellation.md#generated-qyu-binding)
- **Distribute and check.** `catizen sync --registry <origin> --key <public.pem> --repo <path>` verifies Ed25519-signed changes and caches only digests approved in `catizen.lock.json`. Revocation removes cached manifests and missing or revoked pins produce exit code 2. `catizen check` replays approved checks at an exact local revision for CI. The host recomputes assertions from the runner's trace, which depends on a reviewed adapter and pinned Docker image. [Required check setup](docs/CHECKS.md)
- **Review and publish.** The writable Compose demo covers approved publication, signed sync across two repositories, side-by-side repair review, worker path-policy enforcement, and revocation with HTTP 410. [Release demo](docs/demo/README.md)

## Develop and self-host

```sh
npm ci --include=dev --ignore-scripts
npm run verify
node --test apps/api/test/*.test.ts
```

`npm run verify` typechecks, builds, and runs the workspace and marketplace suites with an isolated test home. The separate API integration suite needs Docker for disposable PostgreSQL. The December 5, 2026 check passed **319 workspace tests** and **22 API tests**. Use `npm exec --offline -- catizen --help` to explore the local CLI or `npm run pack:cli` to build an installable tarball.

A local-tarball acceptance run ([`scripts/acceptance/results/patched-tarball.md`](scripts/acceptance/results/patched-tarball.md)) passed **22/22** steps in about 105 s, including a pinned p-memoize clone. The steps cover the CLI, `init`, `preflight`, `guard`, `discover`, `graph`, `propagate`, `library stats`, and MCP save, search, repair, verify, protection-check, rollback, and retire.

The GitHub Verify workflow also checks the API, worker, and runner isolation. Verified pushes to `main` trigger deployment of the API and marketplace to Render. Idle hosted services can add cold-start latency. [Verify workflow](.github/workflows/verify.yml) · [Regression check workflow](.github/workflows/catizen-check.yml) · [Compose and operations](docs/operations/README.md) · [Render deployment](docs/operations/CLOUD_DEPLOY.md) · [Marketplace](apps/marketplace/README.md)

[Technical design PDF](docs/Catizen_Technical_Design.pdf) · [Execution plan](docs/EXECUTION_PLAN.md) · [Release demo](docs/demo/README.md)

## License

Released under the [MIT License](LICENSE).

Superlinked has permission to republish this project as an example.
