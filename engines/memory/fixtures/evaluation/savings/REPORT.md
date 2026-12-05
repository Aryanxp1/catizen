# Catizen A/B Savings Benchmark Report

- **Measured at**: 2026-12-05T14:16:39.086Z
- **Agent**: Claude Code CLI (`claude -p --model haiku --dangerously-skip-permissions`)
- **Retrieval backend**: local-sie (`http://127.0.0.1:18080`, embed: `sentence-transformers/all-MiniLM-L6-v2`, rerank: `cross-encoder/ms-marco-MiniLM-L-6-v2`)
- **Arm B seed corpus**: 58 fixes (55 JS/TS from `data/community-fixes.json` + 3 real-repo case fixes)
- **Reps per case × arm**: 3 (20 total runs; total spend: **$0.2082**)

Claude Code reached its usage limit after 20 scored runs. The empty-store and teammate reuse arms have incomplete coverage. The accompanying JSON contains metrics from every scored run. The current runner uses a smaller, functional-only seed corpus.

## Aggregate Results (all cases)

| Arm | n | Pass Rate | Median Total Tokens (min–max) | Median Uncached Tokens (min–max) | Median Cost (min–max) | Median Wall Time (min–max) | Median Turns | `search_fixes` Rate | Right Fix Rate | `save_fix` Rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **A** | 6 | 6/6 (100%) | 250,016 (199,690–278,881) | 30,086 (28,405–32,993) | $0.0095 ($0.0087–$0.0105) | 23.5s (20.2s–33.9s) | 8.0 | 0% | 0% | 0% |
| **B** | 6 | 6/6 (100%) | 230,545 (211,902–373,183) | 33,339 (32,006–36,445) | $0.0098 ($0.0093–$0.0122) | 23.6s (20.9s–41.9s) | 11.0 | 100% | 100% | 0% |
| **C** | 5 | 5/5 (100%) | 281,837 (249,775–446,331) | 34,822 (33,473–39,151) | $0.0107 ($0.0105–$0.0140) | 29.6s (26.1s–41.1s) | 12.0 | 100% | 0% | 100% |
| **C2** | 3 | 3/3 (100%) | 287,580 (173,875–332,637) | 34,880 (32,072–37,502) | $0.0110 ($0.0090–$0.0120) | 29.8s (20.8s–30.1s) | 13.0 | 100% | 100% | 0% |

#### Savings & Overhead (positive = savings vs Arm A; negative = overhead/cost increase)

| Comparison | Total Tokens Savings | Uncached Tokens Savings | Cost Savings | Wall Time Savings |
| --- | ---: | ---: | ---: | ---: |
| B vs A (Warm Memory vs Control) | +7.8% | -10.8% | -3.5% | -0.6% |
| C2 vs A (Teammate Reuse vs Control) | -15.0% | -15.9% | -16.6% | -27.1% |
| C vs A (Cold Search+Save vs Control) | -12.7% | -15.7% | -13.3% | -26.0% |

### Breakdown: Modeled Small Repros (`fixtures/bench/*`)

| Arm | n | Pass Rate | Median Total Tokens (min–max) | Median Uncached Tokens (min–max) | Median Cost (min–max) | Median Wall Time (min–max) | Median Turns | `search_fixes` Rate | Right Fix Rate | `save_fix` Rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **A** | 6 | 6/6 (100%) | 250,016 (199,690–278,881) | 30,086 (28,405–32,993) | $0.0095 ($0.0087–$0.0105) | 23.5s (20.2s–33.9s) | 8.0 | 0% | 0% | 0% |
| **B** | 6 | 6/6 (100%) | 230,545 (211,902–373,183) | 33,339 (32,006–36,445) | $0.0098 ($0.0093–$0.0122) | 23.6s (20.9s–41.9s) | 11.0 | 100% | 100% | 0% |
| **C** | 5 | 5/5 (100%) | 281,837 (249,775–446,331) | 34,822 (33,473–39,151) | $0.0107 ($0.0105–$0.0140) | 29.6s (26.1s–41.1s) | 12.0 | 100% | 0% | 100% |
| **C2** | 3 | 3/3 (100%) | 287,580 (173,875–332,637) | 34,880 (32,072–37,502) | $0.0110 ($0.0090–$0.0120) | 29.8s (20.8s–30.1s) | 13.0 | 100% | 100% | 0% |

#### Savings & Overhead (positive = savings vs Arm A; negative = overhead/cost increase)

| Comparison | Total Tokens Savings | Uncached Tokens Savings | Cost Savings | Wall Time Savings |
| --- | ---: | ---: | ---: | ---: |
| B vs A (Warm Memory vs Control) | +7.8% | -10.8% | -3.5% | -0.6% |
| C2 vs A (Teammate Reuse vs Control) | -15.0% | -15.9% | -16.6% | -27.1% |
| C vs A (Cold Search+Save vs Control) | -12.7% | -15.7% | -13.3% | -26.0% |

## Per-Case Results (Medians across reps)

| Case | Arm | n | Pass | Total Tokens (min–max) | Cost (min–max) | Wall Time (min–max) | Turns | `search` / Right / `save` | Savings vs A (Tokens / Cost / Time) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `http-negative-timeout` | A | 3 | 3/3 | 234,487 (199,690–278,881) | $0.0095 ($0.0089–$0.0105) | 24.9s (22.0s–33.9s) | 8.0 | n/a | — |
| `http-negative-timeout` | B | 3 | 3/3 | 333,230 (214,694–373,183) | $0.0116 ($0.0098–$0.0122) | 28.7s (24.5s–41.9s) | 15.0 | 100% / 100% / 0% | -42.1% / -21.9% / -15.6% |
| `http-negative-timeout` | C | 3 | 3/3 | 251,357 (249,775–446,331) | $0.0107 ($0.0105–$0.0140) | 29.6s (27.5s–41.1s) | 13.0 | 100% / 0% / 100% | -7.2% / -12.6% / -19.0% |
| `http-negative-timeout` | C2 | 3 | 3/3 | 287,580 (173,875–332,637) | $0.0110 ($0.0090–$0.0120) | 29.8s (20.8s–30.1s) | 13.0 | 100% / 100% / 0% | -22.6% / -15.9% / -20.0% |
| `fastify-string-false-option` | A | 3 | 3/3 | 265,545 (228,436–265,774) | $0.0094 ($0.0087–$0.0096) | 22.6s (20.2s–24.4s) | 8.0 | n/a | — |
| `fastify-string-false-option` | B | 3 | 3/3 | 213,949 (211,902–246,396) | $0.0097 ($0.0093–$0.0098) | 22.6s (20.9s–22.7s) | 10.0 | 100% / 100% / 0% | +19.4% / -2.7% / +0.1% |
| `fastify-string-false-option` | C | 2 | 2/2 | 283,677 (281,837–285,516) | $0.0109 ($0.0106–$0.0113) | 28.2s (26.1s–30.2s) | 11.5 | 100% / 0% / 100% | -6.8% / -16.4% / -24.8% |

## Methodology, Confounders & Honest Caveats

- **Arm A (Control)**: Fresh repo snapshot with no `.mcp.json`, no Catizen `CLAUDE.md` guidance, and no Claude hooks.
- **Arm B (Warm Memory)**: `catizen init --mcp --client claude --hooks` using the local CLI, isolated `HOME`/`XDG_CONFIG_HOME` + `CATIZEN_NO_AUTH_FILE=1` (no prod sync), backed by local SIE and pre-seeded with 58 fixes via MCP `save_fix`.
- **Arm C (Cold Memory)**: Same Catizen setup starting with an empty SQLite fix store; measures cold search overhead and whether the agent saves its passing resolution afterward.
- **Arm C2 (Teammate Reuse)**: Fresh repo copy pointed at the exact SQLite store produced by the paired Arm C run.
- **Confounders**:
  1. **Haiku variance & ceiling effect**: Small sample size (`n=3` per case × arm) with `claude-haiku` means turn-to-turn randomness in whether the model runs extra lint/typecheck passes or explores extra files can swing wall time and tokens significantly.
  2. **Tiny / medium repos understate real-world exploration savings**: The 4 `fixtures/bench/*` repos have 4–5 small source files. On a 5-file codebase, Arm A can read the entire repo in 1–2 turns, whereas MCP tool discovery (`ToolSearch`) + `search_fixes` + `report_fix_outcome`/`save_fix` adds fixed MCP turn overhead (~2–3 extra turns and cache-creation tokens). Larger repos (`p-queue`, `async-cache-dedupe`, `swr`) give a fairer picture, though still smaller than multi-service monorepos.
  3. **Public repo contamination**: `p-queue`, `async-cache-dedupe`, and `swr` are open-source libraries that may appear in Haiku's pretraining data.
  4. **Seeded memory is best-case**: Arm B has an expertly written verified fix summary already present in the 58-fix store; Arm C2 reflects realistic agent-authored fixes saved by Haiku itself.
