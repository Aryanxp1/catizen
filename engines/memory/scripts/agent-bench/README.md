# Agent benchmark harness

Three scripts live here:

| Script | Spends API tokens? | Purpose |
| --- | --- | --- |
| `run-0.3.0.mjs` | yes | Original two-arm A/B benchmark (`A` baseline vs `catizen@0.3.0` or `--tarball`). Now also reports monetary cost and uncached/cached token medians and paired deltas. |
| `run-6arm.mjs` | yes (default mode) | Six-arm benchmark (A–F). Also has `--dry-run` (validation only) and `--repeated-check` (0-token guard reruns). |
| `pricing.mjs` | no | Rate table and `estimateCostUsd()`. `--self-test` checks the arithmetic. |

All commands run from the repo root.

```bash
node scripts/agent-bench/pricing.mjs --self-test
node scripts/agent-bench/run-6arm.mjs --dry-run --tarball /tmp/catizen-r4.tgz
node scripts/agent-bench/run-6arm.mjs --repeated-check --tarball /tmp/catizen-r4.tgz --output /tmp/repeated.json
node scripts/agent-bench/run-6arm.mjs --harness codex --arms A,B,E,F --tarball /tmp/catizen-r4.tgz --reps 3
```

## The six arms

| Arm | Agent | Catizen | Web search | Notes |
| --- | --- | --- | --- | --- |
| `A` | coding agent alone | none | off | Baseline. |
| `B` | coding agent | none | on | Web/GitHub search only. |
| `C` | coding agent | none | on | Plus a persistent scratchpad: `scratchpads/<arm>-<scenario>/` under the run's temp dir is shared across reps of the same run, so notes can carry over. Notes carrying over is a deliberate confound. |
| `D` | coding agent | `catizen@0.3.0` from npm | off | Historical baseline. |
| `E` | coding agent | upgraded build (`--tarball`) | off | Candidate. |
| `F` | coding agent | upgraded build (`--tarball`) | on | Catizen first; web search allowed as fallback. |

Each arm starts from a fresh copy of the fixture repo and an isolated `HOME`. Catizen arms run `catizen init --mcp --client <harness>` after installing the package into a per-trial prefix. Arm prompts share the base task text. Arms add only a one-sentence note: Catizen availability (D/E/F), web-search permission (B/C/F), or scratchpad path (C).

Default `--arms` is `A,B,E,F`. `C` and `D` must be requested explicitly.

### Web-search support by harness

Web search is never faked. If a harness can't enable it, the arm's trials are written with `status: "UNSUPPORTED_BY_HARNESS"`, are not run, and are excluded from statistics.

| Harness | Mechanism | Probe result on this host (2026-12-06) |
| --- | --- | --- |
| `codex` | `codex exec -c web_search="live"` (and `-c web_search="disabled"` for non-web arms) | `codex exec --search --help` **rejected**, exit 2 (`--search` exists only on the interactive root command). `codex exec --strict-config -c web_search="live" --help` exit 0. `web_search="disabled"` also exit 0. Accepted by the parser only. Live behaviour is confirmed per trial by counting `web_search` items in the JSONL. |
| `claude` | `claude -p --allowedTools WebSearch,WebFetch` (non-web arms use `--disallowedTools`) | `claude` 2.1.332. `--help` lists `--allowedTools`, `--disallowedTools`, `--permission-mode`, `--strict-mcp-config`, `--output-format`. `WebSearch` and `WebFetch` strings are present in the installed binary. Not run live in this session, so no per-trial behaviour is confirmed yet. |

The codex probe also requires `web_search="disabled"` to parse, since non-web arms depend on it. If either value fails, `codex` is reported unavailable.

## Metrics

Per trial, `totalTokens`, `uncachedInputTokens`, `cachedInputTokens`, and `outputTokens` are computed the same way for both harnesses:

- **codex**: `input_tokens` already includes cached input. `totalTokens = input + output`, `cachedInputTokens = cached_input_tokens`, `uncachedInputTokens = input − cached`.
- **claude**: `usage.input_tokens` excludes cache reads and cache writes. `uncachedInputTokens = input_tokens + cache_creation_input_tokens`, `cachedInputTokens = cache_read_input_tokens`, `totalTokens = uncached + cached + output`.

Other per-trial fields: `wallSeconds`, `hiddenPass` (hidden regression test), `toolCalls`, `webSearchEvents`, `mcpInteractions` (search_fixes candidates, used for false-guidance counts), and `protectionRegressionProbe` (protected scenario, Catizen arms only: break the guard, run `catizen guard`, restore).

`overall` and `aggregate` report median and IQR for each metric, plus `pairedVs` deltas (`other minus base`, base = `A` if present). Deltas are paired by scenario and rep.

## Monetary cost (`costUsd`)

`costUsd` is an **estimate** from list prices. It is not a billing figure.

```
costUsd = uncachedInputTokens × input_rate
        + cachedInputTokens × cachedInput_rate
        + outputTokens × output_rate       (all rates per 1,000,000 tokens)
```

Claude's self-reported `total_cost_usd` is stored separately as `reportedCostUsd` when available. Compare the two only as a sanity check.

### Pricing table (`pricing.mjs`, as of 2026-12-06)

| Model | Input | Cached input | Output | Confidence |
| --- | --- | --- | --- | --- |
| `gpt-6.2-sol` | $2.00 | $0.10 | $10.00 | secondary (aggregators) |
| `gpt-6-luna` | $0.10 | $0.01 | $0.50 | secondary (aggregators; OpenAI model page for cached rate) |
| `claude-haiku-4-5` | $1.00 | $0.10 | $5.00 | input/output from Anthropic's Haiku 4.5 announcement; cache rate secondary |
| `claude-sonnet-4-6` | $3.00 | $0.30 | $15.00 | input/output from Anthropic/aggregators; cache rate secondary; an Anthropic PDF lists $2.50/$12.50 for the ≤200K tier, unresolved |

Sources consulted: `https://www.anthropic.com/news/claude-haiku-4-5`; `https://docs.claude.com/en/docs/about-claude/pricing` (cache and batch rates were not readable on the page); `https://pricepertoken.com/pricing-page/model/openai-gpt-6.2-sol`; `https://developers.openai.com/docs/models/gpt-6-luna`. The OpenAI pricing page was not retrieved, so the `gpt-6.2-sol` and `gpt-6-luna` rates are not confirmed against the provider.

Assumptions and limits:

- **List prices only.** Batch, priority, regional, and long-context surcharges are ignored. OpenAI lists a long-context tier at ≥272K input tokens; these trials are far below that.
- **Cache writes** (Claude `cache_creation_input_tokens`) are billed at the uncached input rate. Anthropic bills 5-minute writes at 1.25× input, so this understates Claude cost when caching is active.
- **Unknown models** return `costUsd: null` and are excluded from cost statistics. Models without a table entry (e.g. `claude-haiku-5-5`, `claude-sonnet-5-5`) are not guessed.
- **Overrides.** `--pricing <file.json>` replaces or adds entries. Format: `{ "<model>": { "rates": { "input": n, "cachedInput": n, "output": n }, "pricingSource": "..." } }`. Use this to pin confirmed rates before publishing dollar figures.

Every cost value is tagged `estimated: true` and carries its `pricingSource`.

## Dry run (`--dry-run`)

Validates without spending tokens:

- scenario repos, hidden tests, and prompts exist
- the tarball exists and is a valid npm package (required for E/F)
- harness CLI present and web-search capability probed (`SUPPORTED` / `UNSUPPORTED_BY_HARNESS`)
- pricing entry present and its confidence level
- planned and skipped trial counts

Prints JSON. Exit 1 if any hard error (missing tarball, missing fixture, unavailable harness); exit 0 otherwise. Warnings (secondary pricing, unsupported web arms) do not fail the run.

Measured on this host with `--tarball /tmp/catizen-r4.tgz`: codex `ok: true`, 0 errors, 1 warning (secondary pricing for `gpt-6.2-sol`). Planned trials 72 (6 scenarios × 3 reps × arms A,B,E,F). Without `--tarball`, E/F error out with exit 1.

## Repeated-investigation check (`--repeated-check`)

Measures what a repeated investigation costs once the protection is already qualified. It makes **no LLM calls**:

1. Install the package (`--tarball`, default `catizen@0.4.0`) into an isolated prefix.
2. For each protected fixture, `git init` and write a lock that protects `src/transport.js`.
3. Cold `catizen guard --json`, then `--warm-reruns` (default 5) warm reruns. Record wall time, exit code, and per-vaccine status (`PASS`, `CACHED_PASS`, …).
4. **Zero frontier tokens:** every run sets `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, and `CATIZEN_API_URL` to a closed port (`127.0.0.1:9`) and removes API keys. Exit 0 on every warm rerun means no frontier response was required. Reported as `frontierTokens: 0`, or `NOT_VERIFIED` otherwise.
5. Regression probe (unless `--no-regression-probe`): break the positive-timeout guard, run guard (expect nonzero), restore, run guard again (expect 0).
6. Compare the warm median with the historical arm-A median wall time from the committed `results-0.3.0.json`. This is a different run and model, so the speedup is indicative only.

Output: `fixtures/evaluation/agent/repeated-check.json` by default; use `--output` to redirect.

Measured on this host with `--tarball /tmp/catizen-r4.tgz` (single protected scenario, 5 warm reruns; two runs gave cold 1979 ms and 2494 ms):

| Metric | Value |
| --- | --- |
| Cold guard | ~2.0–2.5 s, `PASS` |
| Warm guard median | ~1.2–1.4 s, `CACHED_PASS` on every rerun |
| Frontier tokens | 0 (warm reruns exit 0 with closed endpoints) |
| Regression probe | guard exit 1 `FAIL` after breaking the guard; restored; guard exit 0 after restore |
| Historical agent-arm median | 40.8 s (from `results-0.3.0.json`) |

**The sub-second warm target was not met.** Warm reruns are about 1.2–1.4 s, dominated by Node startup and TypeScript module load for `catizen guard` (not profiled). The cached evidence path works (`CACHED_PASS`), but per-invocation overhead is above one second on this host.

## Verification status

- `node --check` passes for all three scripts.
- `pricing.mjs --self-test` passes.
- `run-0.3.0.mjs --reps 0` and a fake-codex run (no tokens) exercise the new cost and cached-token fields. Cost matches a hand calculation.
- `run-6arm.mjs` live path was exercised with **fake** codex and claude binaries (arms A,B,E,F, one scenario, one rep). This checks plumbing, metric parsing, pricing, and the unsupported-arm path. It does not measure real agent behaviour.
- **Not done:** real live trials for either harness (these cost API tokens). Whether `codex exec -c web_search="live"` actually performs searches, and whether `claude --allowedTools WebSearch,WebFetch` works for `-p`, are both unverified until a live trial shows `webSearchEvents > 0`.
- Arm C's scratchpad persists across reps within one run, which confounds reps with each other. Treat C's repeats as non-independent.

## Backward compatibility (`run-0.3.0.mjs`)

Existing flags are unchanged: `--tarball`, `--reps`, `--concurrency`, `--model`, `--effort`, `--output`, `--timeout-ms`, `--scenarios`, `--arms`. The only addition is an optional `--pricing <file.json>`.

New output fields: per-trial `costUsd`, `costBreakdown`, `cachedInputTokens`. Aggregate and overall blocks now also include `cachedInputTokens` and `costUsd` (median/IQR), and paired `B minus A` deltas for both. `meta.costEstimate` records the pricing source.
