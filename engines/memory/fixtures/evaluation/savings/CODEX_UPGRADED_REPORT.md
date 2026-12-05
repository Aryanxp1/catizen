# Catizen A/B Savings Benchmark Report (Codex CLI)

- **Measured at**: 2026-12-05T17:22:39.002Z
- **Agent**: Codex CLI (`codex exec --json --ephemeral --dangerously-bypass-approvals-and-sandbox --model gpt-6.2-sol -c model_reasoning_effort="low"`)
- **Codex version / auth**: codex-cli 0.167.0 (Logged in using ChatGPT)
- **Billing / cost**: ChatGPT subscription quota (no per-run USD billing reported by `codex exec --json`; dollar cost omitted rather than estimated)
- **Retrieval backend**: local-sie (`http://127.0.0.1:18080`, embed: `sentence-transformers/all-MiniLM-L6-v2`, rerank: `cross-encoder/ms-marco-MiniLM-L-6-v2`)
- **Arm B seed corpus**: 5 fixes (2 JS/TS from `data/community-fixes.json` + 3 real-repo case fixes)
- **Coverage**: 6/6 valid runs (100.0%; target 1 reps × 3 cases × 2 arms; infra errors: 0)

> [!NOTE]
> **Codex JSON token semantics**: In `codex exec --json`, `usage.cached_input_tokens` is a subset of `usage.input_tokens` (`cached_input_tokens <= input_tokens`). Accordingly, `Total Tokens = input_tokens + output_tokens`, `Uncached Input = input_tokens - cached_input_tokens`, and `Uncached Tokens = (input_tokens - cached_input_tokens) + output_tokens`.

## Aggregate Results (all cases)

| Arm | n | Pass Rate (Fail / TO) | Median Total Tokens (min–max) | Median Cached Input | Median Uncached Tokens (min–max) | Cmds (med) | Median Wall Time (min–max) | `search` / Right / `save` / `outcome` (calls) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **A** | 3 | 3/3 (100%; 0F/0T) | 621,701 (396,222–823,561) | 587,776 | 33,925 (15,038–70,665) | 12.0 | 121.3s (118.2s–173.0s) | n/a (0) |
| **B** | 3 | 3/3 (100%; 0F/0T) | 499,454 (322,001–579,447) | 464,512 | 34,942 (26,871–35,921) | 15.0 | 120.5s (66.8s–125.4s) | 100% / 100% / 0% / 0% (3) |

#### Savings & Overhead (positive = savings vs Arm A; negative = overhead/cost increase)

| Comparison | Total Tokens Savings | Uncached Tokens Savings | Cached Input Savings | Cost Savings | Wall Time Savings |
| --- | ---: | ---: | ---: | ---: | ---: |
| B vs A (Warm Memory vs Control) | +19.7% | -3.0% | +21.0% | n/a | +0.7% |

### Breakdown: Real Repositories (`fixtures/cases/*`)

| Arm | n | Pass Rate (Fail / TO) | Median Total Tokens (min–max) | Median Cached Input | Median Uncached Tokens (min–max) | Cmds (med) | Median Wall Time (min–max) | `search` / Right / `save` / `outcome` (calls) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **A** | 3 | 3/3 (100%; 0F/0T) | 621,701 (396,222–823,561) | 587,776 | 33,925 (15,038–70,665) | 12.0 | 121.3s (118.2s–173.0s) | n/a (0) |
| **B** | 3 | 3/3 (100%; 0F/0T) | 499,454 (322,001–579,447) | 464,512 | 34,942 (26,871–35,921) | 15.0 | 120.5s (66.8s–125.4s) | 100% / 100% / 0% / 0% (3) |

#### Savings & Overhead (positive = savings vs Arm A; negative = overhead/cost increase)

| Comparison | Total Tokens Savings | Uncached Tokens Savings | Cached Input Savings | Cost Savings | Wall Time Savings |
| --- | ---: | ---: | ---: | ---: | ---: |
| B vs A (Warm Memory vs Control) | +19.7% | -3.0% | +21.0% | n/a | +0.7% |

## Per-Case Results (Medians across reps)

| Case | Arm | n | Pass | Total Tokens (min–max) | Cached / Uncached Tokens | Wall Time (min–max) | `search` / Right / `save` / `outcome` | Savings vs A (Total / Uncached / Time) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `p-queue-241-queued-abort` | A | 1/1 | 1/1 | 396,222 (396,222–396,222) | 381,184 / 15,038 | 118.2s (118.2s–118.2s) | n/a | — |
| `p-queue-241-queued-abort` | B | 1/1 | 1/1 | 499,454 (499,454–499,454) | 464,512 / 34,942 | 120.5s (120.5s–120.5s) | 100% / 100% / 0% / 0% (1) | -26.1% / -132.4% / -1.9% |
| `async-deduplication` | A | 1/1 | 1/1 | 621,701 (621,701–621,701) | 587,776 / 33,925 | 121.3s (121.3s–121.3s) | n/a | — |
| `async-deduplication` | B | 1/1 | 1/1 | 322,001 (322,001–322,001) | 286,080 / 35,921 | 66.8s (66.8s–66.8s) | 100% / 100% / 0% / 0% (1) | +48.2% / -5.9% / +45.0% |
| `swr-4355-stale-page` | A | 1/1 | 1/1 | 823,561 (823,561–823,561) | 752,896 / 70,665 | 173.0s (173.0s–173.0s) | n/a | — |
| `swr-4355-stale-page` | B | 1/1 | 1/1 | 579,447 (579,447–579,447) | 552,576 / 26,871 | 125.4s (125.4s–125.4s) | 100% / 100% / 0% / 0% (1) | +29.6% / +62.0% / +27.5% |

## Methodology, Confounders & Honest Caveats

- **Arm A (Control)**: Fresh repo snapshot with no `.codex/config.toml`, no `AGENTS.md`, no Catizen MCP/shim, and an isolated `CODEX_HOME` (auth + fixed model/effort + trusted worktree only; no global user hooks, plugins, or `~/.codex/AGENTS.md`).
- **Arm B (Warm Memory)**: `catizen init --mcp --client codex` (note: `--hooks` is not supported for `codex` in `packages/cli/src/init-mcp.ts`), isolated `HOME`/`XDG_CONFIG_HOME`/`CODEX_HOME` + `CATIZEN_NO_AUTH_FILE=1` (no prod sync), backed by local SIE and pre-seeded with 5 fixes via MCP `save_fix`.
- **Arm C (Cold Memory)**: Same Catizen setup starting with an empty SQLite fix store; measures cold search overhead and whether the agent saves its passing resolution afterward.
- **Arm C2 (Teammate Reuse)**: Fresh repo copy pointed at the exact SQLite store produced by the paired Arm C run.
- **Confounders**:
  1. **Model variance & ceiling effect**: Small sample size (`n=1` per case × arm) with `gpt-6.2-sol` means turn-to-turn randomness in extra test/typecheck passes or file exploration can swing wall time and tokens significantly.
  2. **Tiny / medium repos understate real-world exploration savings**: The 2 `fixtures/bench/*` repos have 4–5 small source files. On a 5-file codebase, Arm A can read the entire repo in 1–2 turns, whereas MCP tool call + `search_fixes` + `report_fix_outcome`/`save_fix` adds fixed MCP turn overhead. Larger repos (`p-queue`, `async-cache-dedupe`, `swr`) give a fairer picture, though still smaller than multi-service monorepos.
  3. **Public repo contamination**: `p-queue`, `async-cache-dedupe`, and `swr` are open-source libraries that may appear in model pretraining data.
  4. **Seeded memory is best-case**: Arm B has an expertly written verified fix summary already present in the seeded store; Arm C2 reflects realistic agent-authored fixes saved by the coding agent itself.

