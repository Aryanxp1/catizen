# Catizen A/B Savings Benchmark Report (Codex CLI)

- **Measured at**: 2026-12-05T16:00:42.631Z
- **Agent**: Codex CLI (`codex exec --json --ephemeral --dangerously-bypass-approvals-and-sandbox --model gpt-6.2-sol -c model_reasoning_effort="low"`)
- **Codex version / auth**: codex-cli 0.167.0 (Logged in using ChatGPT)
- **Billing / cost**: ChatGPT subscription quota (no per-run USD billing reported by `codex exec --json`; dollar cost omitted rather than estimated)
- **Retrieval backend**: local-sie (`http://127.0.0.1:18080`, embed: `sentence-transformers/all-MiniLM-L6-v2`, rerank: `cross-encoder/ms-marco-MiniLM-L-6-v2`)
- **Arm B seed corpus**: 58 fixes (55 JS/TS from `data/community-fixes.json` + 3 real-repo case fixes)
- **Coverage**: 34/56 valid runs (60.7%; target 2 reps × 7 cases × 4 arms; infra errors: 0)

The benchmark stopped after these 34 scored runs. The second repetition is incomplete, so aggregate median comparisons across all available rows use unequal case coverage. The main README presents the balanced pilot and the complete case/repetition groups. The accompanying JSON contains metrics from every scored run. The current runner uses a smaller, functional-only case set and seed corpus.

> [!NOTE]
> **Codex JSON token semantics**: In `codex exec --json`, `usage.cached_input_tokens` is a subset of `usage.input_tokens` (`cached_input_tokens <= input_tokens`). Accordingly, `Total Tokens = input_tokens + output_tokens`, `Uncached Input = input_tokens - cached_input_tokens`, and `Uncached Tokens = (input_tokens - cached_input_tokens) + output_tokens`.

## Aggregate Results (all cases)

| Arm | n | Pass Rate (Fail / TO) | Median Total Tokens (min–max) | Median Cached Input | Median Uncached Tokens (min–max) | Cmds (med) | Median Wall Time (min–max) | `search` / Right / `save` / `outcome` (calls) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **A** | 9 | 8/9 (89%; 1F/0T) | 261,349 (68,430–774,373) | 243,840 | 17,486 (8,730–35,173) | 7.0 | 92.7s (22.9s–140.6s) | n/a (0) |
| **B** | 9 | 9/9 (100%; 0F/0T) | 378,392 (137,024–633,335) | 348,544 | 29,848 (14,272–39,915) | 7.0 | 91.0s (32.5s–166.9s) | 100% / 100% / 0% / 100% (18) |
| **C** | 8 | 8/8 (100%; 0F/0T) | 263,422 (106,033–553,701) | 232,448 | 24,223 (5,937–51,736) | 8.5 | 62.8s (24.2s–108.8s) | 88% / 0% / 88% / 0% (14) |
| **C2** | 8 | 8/8 (100%; 0F/0T) | 225,894 (86,782–583,318) | 202,752 | 23,142 (5,758–47,382) | 7.5 | 64.0s (30.2s–101.4s) | 88% / 88% / 0% / 88% (14) |

#### Savings & Overhead (positive = savings vs Arm A; negative = overhead/cost increase)

| Comparison | Total Tokens Savings | Uncached Tokens Savings | Cached Input Savings | Cost Savings | Wall Time Savings |
| --- | ---: | ---: | ---: | ---: | ---: |
| B vs A (Warm Memory vs Control) | -44.8% | -70.7% | -42.9% | n/a | +1.9% |
| C2 vs A (Teammate Reuse vs Control) | +13.6% | -32.3% | +16.9% | n/a | +31.0% |
| C vs A (Cold Search+Save vs Control) | -0.8% | -38.5% | +4.7% | n/a | +32.3% |

### Breakdown: Real Repositories (`fixtures/cases/*`)

| Arm | n | Pass Rate (Fail / TO) | Median Total Tokens (min–max) | Median Cached Input | Median Uncached Tokens (min–max) | Cmds (med) | Median Wall Time (min–max) | `search` / Right / `save` / `outcome` (calls) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **A** | 5 | 4/5 (80%; 1F/0T) | 385,930 (261,349–774,373) | 356,352 | 29,578 (10,085–35,173) | 12.0 | 104.2s (92.7s–140.6s) | n/a (0) |
| **B** | 5 | 5/5 (100%; 0F/0T) | 463,393 (378,392–633,335) | 424,832 | 37,343 (29,848–39,915) | 12.0 | 100.2s (91.0s–166.9s) | 100% / 100% / 0% / 100% (10) |
| **C** | 4 | 4/4 (100%; 0F/0T) | 397,734 (381,592–553,701) | 358,400 | 50,180 (28,456–51,736) | 13.0 | 103.6s (82.6s–108.8s) | 100% / 0% / 100% / 0% (8) |
| **C2** | 4 | 4/4 (100%; 0F/0T) | 372,100 (285,727–583,318) | 340,224 | 31,876 (26,143–47,382) | 9.5 | 99.4s (76.2s–101.4s) | 100% / 100% / 0% / 100% (8) |

#### Savings & Overhead (positive = savings vs Arm A; negative = overhead/cost increase)

| Comparison | Total Tokens Savings | Uncached Tokens Savings | Cached Input Savings | Cost Savings | Wall Time Savings |
| --- | ---: | ---: | ---: | ---: | ---: |
| B vs A (Warm Memory vs Control) | -20.1% | -26.3% | -19.2% | n/a | +3.9% |
| C2 vs A (Teammate Reuse vs Control) | +3.6% | -7.8% | +4.5% | n/a | +4.6% |
| C vs A (Cold Search+Save vs Control) | -3.1% | -69.7% | -0.6% | n/a | +0.6% |

### Breakdown: Modeled Small Repros (`fixtures/bench/*`)

| Arm | n | Pass Rate (Fail / TO) | Median Total Tokens (min–max) | Median Cached Input | Median Uncached Tokens (min–max) | Cmds (med) | Median Wall Time (min–max) | `search` / Right / `save` / `outcome` (calls) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **A** | 4 | 4/4 (100%; 0F/0T) | 96,934 (68,430–106,092) | 85,952 | 12,175 (8,730–17,486) | 4.5 | 33.0s (22.9s–38.6s) | n/a (0) |
| **B** | 4 | 4/4 (100%; 0F/0T) | 147,074 (137,024–161,779) | 127,104 | 19,970 (14,272–20,979) | 4.5 | 38.8s (32.5s–45.0s) | 100% / 100% / 0% / 100% (8) |
| **C** | 4 | 4/4 (100%; 0F/0T) | 119,912 (106,033–145,251) | 102,400 | 12,622 (5,937–19,990) | 4.5 | 35.9s (24.2s–43.0s) | 75% / 0% / 75% / 0% (6) |
| **C2** | 4 | 4/4 (100%; 0F/0T) | 122,864 (86,782–166,060) | 105,728 | 17,136 (5,758–20,140) | 5.0 | 35.0s (30.2s–51.8s) | 75% / 75% / 0% / 75% (6) |

#### Savings & Overhead (positive = savings vs Arm A; negative = overhead/cost increase)

| Comparison | Total Tokens Savings | Uncached Tokens Savings | Cached Input Savings | Cost Savings | Wall Time Savings |
| --- | ---: | ---: | ---: | ---: | ---: |
| B vs A (Warm Memory vs Control) | -51.7% | -64.0% | -47.9% | n/a | -17.8% |
| C2 vs A (Teammate Reuse vs Control) | -26.7% | -40.7% | -23.0% | n/a | -6.2% |
| C vs A (Cold Search+Save vs Control) | -23.7% | -3.7% | -19.1% | n/a | -8.8% |

## Per-Case Results (Medians across reps)

| Case | Arm | n | Pass | Total Tokens (min–max) | Cached / Uncached Tokens | Wall Time (min–max) | `search` / Right / `save` / `outcome` | Savings vs A (Total / Uncached / Time) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `p-queue-241-queued-abort` | A | 2/2 | 1/2 | 266,368 (261,349–271,387) | 247,552 / 18,816 | 103.6s (103.0s–104.2s) | n/a | — |
| `p-queue-241-queued-abort` | B | 2/2 | 2/2 | 450,556 (378,392–522,719) | 416,960 / 33,596 | 106.2s (100.2s–112.1s) | 100% / 100% / 0% / 100% (4) | -69.1% / -78.5% / -2.5% |
| `p-queue-241-queued-abort` | C | 2/2 | 2/2 | 390,304 (381,592–399,016) | 350,208 / 40,096 | 103.6s (99.8s–107.4s) | 100% / 0% / 100% / 0% (4) | -46.5% / -113.1% / +0.0% |
| `p-queue-241-queued-abort` | C2 | 2/2 | 2/2 | 321,648 (285,727–357,569) | 294,592 / 27,056 | 100.4s (99.4s–101.4s) | 100% / 100% / 0% / 100% (4) | -20.8% / -43.8% / +3.1% |
| `async-deduplication` | A | 2/2 | 2/2 | 580,152 (385,930–774,373) | 547,776 / 32,376 | 115.1s (92.7s–137.5s) | n/a | — |
| `async-deduplication` | B | 2/2 | 2/2 | 548,364 (463,393–633,335) | 511,616 / 36,748 | 128.9s (91.0s–166.9s) | 100% / 100% / 0% / 100% (4) | +5.5% / -13.5% / -12.0% |
| `async-deduplication` | C | 1/2 | 1/1 | 396,451 (396,451–396,451) | 346,240 / 50,211 | 82.6s (82.6s–82.6s) | 100% / 0% / 100% / 0% (2) | +31.7% / -55.1% / +28.3% |
| `async-deduplication` | C2 | 1/2 | 1/1 | 386,630 (386,630–386,630) | 350,848 / 35,782 | 76.2s (76.2s–76.2s) | 100% / 100% / 0% / 100% (2) | +33.4% / -10.5% / +33.8% |
| `swr-4355-stale-page` | A | 1/2 | 1/1 | 760,447 (760,447–760,447) | 728,960 / 31,487 | 140.6s (140.6s–140.6s) | n/a | — |
| `swr-4355-stale-page` | B | 1/2 | 1/1 | 456,427 (456,427–456,427) | 416,512 / 39,915 | 94.0s (94.0s–94.0s) | 100% / 100% / 0% / 100% (2) | +40.0% / -26.8% / +33.1% |
| `swr-4355-stale-page` | C | 1/2 | 1/1 | 553,701 (553,701–553,701) | 503,552 / 50,149 | 108.8s (108.8s–108.8s) | 100% / 0% / 100% / 0% (2) | +27.2% / -59.3% / +22.7% |
| `swr-4355-stale-page` | C2 | 1/2 | 1/1 | 583,318 (583,318–583,318) | 535,936 / 47,382 | 99.5s (99.5s–99.5s) | 100% / 100% / 0% / 100% (2) | +23.3% / -50.5% / +29.3% |
| `http-negative-timeout` | A | 1/2 | 1/1 | 88,218 (88,218–88,218) | 79,488 / 8,730 | 36.5s (36.5s–36.5s) | n/a | — |
| `http-negative-timeout` | B | 1/2 | 1/1 | 147,920 (147,920–147,920) | 127,616 / 20,304 | 44.9s (44.9s–44.9s) | 100% / 100% / 0% / 100% (2) | -67.7% / -132.6% / -23.2% |
| `http-negative-timeout` | C | 1/2 | 1/1 | 145,251 (145,251–145,251) | 135,040 / 10,211 | 36.4s (36.4s–36.4s) | 100% / 0% / 100% / 0% (2) | -64.7% / -17.0% / +0.1% |
| `http-negative-timeout` | C2 | 1/2 | 1/1 | 166,060 (166,060–166,060) | 145,920 / 20,140 | 51.8s (51.8s–51.8s) | 100% / 100% / 0% / 100% (2) | -88.2% / -130.7% / -41.9% |
| `fastify-string-false-option` | A | 1/2 | 1/1 | 106,092 (106,092–106,092) | 92,416 / 13,676 | 29.4s (29.4s–29.4s) | n/a | — |
| `fastify-string-false-option` | B | 1/2 | 1/1 | 146,228 (146,228–146,228) | 126,592 / 19,636 | 32.7s (32.7s–32.7s) | 100% / 100% / 0% / 100% (2) | -37.8% / -43.6% / -11.2% |
| `fastify-string-false-option` | C | 1/2 | 1/1 | 121,878 (121,878–121,878) | 101,888 / 19,990 | 35.3s (35.3s–35.3s) | 100% / 0% / 100% / 0% (2) | -14.9% / -46.2% / -19.9% |
| `fastify-string-false-option` | C2 | 1/2 | 1/1 | 124,947 (124,947–124,947) | 107,520 / 17,427 | 31.4s (31.4s–31.4s) | 100% / 100% / 0% / 100% (2) | -17.8% / -27.4% / -6.5% |
| `hono-sse-retry-injection` | A | 1/2 | 1/1 | 68,430 (68,430–68,430) | 50,944 / 17,486 | 22.9s (22.9s–22.9s) | n/a | — |
| `hono-sse-retry-injection` | B | 1/2 | 1/1 | 137,024 (137,024–137,024) | 122,752 / 14,272 | 32.5s (32.5s–32.5s) | 100% / 100% / 0% / 100% (2) | -100.2% / +18.4% / -42.3% |
| `hono-sse-retry-injection` | C | 1/2 | 1/1 | 106,033 (106,033–106,033) | 100,096 / 5,937 | 24.2s (24.2s–24.2s) | 0% / 0% / 0% / 0% (0) | -55.0% / +66.0% / -6.0% |
| `hono-sse-retry-injection` | C2 | 1/2 | 1/1 | 86,782 (86,782–86,782) | 81,024 / 5,758 | 30.2s (30.2s–30.2s) | 0% / 0% / 0% / 0% (0) | -26.8% / +67.1% / -32.0% |
| `record-proto-key` | A | 1/2 | 1/1 | 105,650 (105,650–105,650) | 94,976 / 10,674 | 38.6s (38.6s–38.6s) | n/a | — |
| `record-proto-key` | B | 1/2 | 1/1 | 161,779 (161,779–161,779) | 140,800 / 20,979 | 45.0s (45.0s–45.0s) | 100% / 100% / 0% / 100% (2) | -53.1% / -96.5% / -16.5% |
| `record-proto-key` | C | 1/2 | 1/1 | 117,945 (117,945–117,945) | 102,912 / 15,033 | 43.0s (43.0s–43.0s) | 100% / 0% / 100% / 0% (2) | -11.6% / -40.8% / -11.5% |
| `record-proto-key` | C2 | 1/2 | 1/1 | 120,780 (120,780–120,780) | 103,936 / 16,844 | 38.6s (38.6s–38.6s) | 100% / 100% / 0% / 100% (2) | -14.3% / -57.8% / -0.1% |

## Methodology, Confounders & Honest Caveats

- **Arm A (Control)**: Fresh repo snapshot with no `.codex/config.toml`, no `AGENTS.md`, no Catizen MCP/shim, and an isolated `CODEX_HOME` (auth + fixed model/effort + trusted worktree only; no global user hooks, plugins, or `~/.codex/AGENTS.md`).
- **Arm B (Warm Memory)**: `catizen init --mcp --client codex` (note: `--hooks` is not supported for `codex` in `packages/cli/src/init-mcp.ts`), isolated `HOME`/`XDG_CONFIG_HOME`/`CODEX_HOME` + `CATIZEN_NO_AUTH_FILE=1` (no prod sync), backed by local SIE and pre-seeded with 58 fixes via MCP `save_fix`.
- **Arm C (Cold Memory)**: Same Catizen setup starting with an empty SQLite fix store; measures cold search overhead and whether the agent saves its passing resolution afterward.
- **Arm C2 (Teammate Reuse)**: Fresh repo copy pointed at the exact SQLite store produced by the paired Arm C run.
- **Confounders**:
  1. **Model variance & ceiling effect**: Small sample size (`n=2` per case × arm) with `gpt-6.2-sol` means turn-to-turn randomness in extra test/typecheck passes or file exploration can swing wall time and tokens significantly.
  2. **Tiny / medium repos understate real-world exploration savings**: The 4 `fixtures/bench/*` repos have 4–5 small source files. On a 5-file codebase, Arm A can read the entire repo in 1–2 turns, whereas MCP tool call + `search_fixes` + `report_fix_outcome`/`save_fix` adds fixed MCP turn overhead. Larger repos (`p-queue`, `async-cache-dedupe`, `swr`) give a fairer picture, though still smaller than multi-service monorepos.
  3. **Public repo contamination**: `p-queue`, `async-cache-dedupe`, and `swr` are open-source libraries that may appear in model pretraining data.
  4. **Seeded memory is best-case**: Arm B has an expertly written verified fix summary already present in the seeded store; Arm C2 reflects realistic agent-authored fixes saved by the coding agent itself.
