# Catizen 0.3.0 real-user agent benchmark

## CatizenOps

- **Accuracy B ≥ A? FAIL.** A: 14/15 (93.3%); B: 13/15 (86.7%). Hidden failures: A http-negative-timeout-protected r2, B http-negative-timeout-protected r2, B http-negative-timeout-protected r3.
- **B faster on recurring-fix hits? FAIL.** Hono and Fastify passed 3/3 in both arms, but paired B−A median times were +7.97s and +5.64s.
- **B ≤ A on misses with minimal overhead? FAIL.** Both held-out paths passed 3/3 in both arms; paired wall deltas were +1.33s and +4.11s. B used more tokens on both.
- **Overall wall time B < A? FAIL.** B median 40.47s versus A 36.58s; paired median B−A +4.69s (IQR 1.33–6.96).
- **Zero false-guidance incidents? PASS.** All 9/9 captured search calls returned NO_MATCH with no candidates; the two searches on hard-negative tasks returned CONTINUE_WITHOUT_CATIZEN.
- **Protection checks:** B called check_protected_changes 3/3 times; each returned PASS. It reran affected checks 2/2 times and skipped one unaffected change. A forced regression made CLI guard exit 1 with FAIL in 925ms; all three probes detected it and restored source.

## Method

- Arm A ran plain `codex exec --json`. Arm B installed catizen@0.3.0 with `npm install --prefix <isolated-prefix> --ignore-scripts --include=dev` in an isolated HOME, then ran `catizen init --mcp --client codex --repo <trial-repo>`. Each trial had a fresh repo and Codex home; fixture dependencies were installed before timing.
- Both arms used Codex CLI with gpt-6.2-sol, reasoning effort low. Agent wall time is Codex process duration. npm install, MCP init, fixture install, post-score guard probes and hidden-test scoring are excluded.
- Hidden tests were copied into each trial only after Codex exited; prompts requested visible project tests and did not expose hidden paths or assertions.
- **Arm C unavailable:** root `codex --help` lists --search; `codex exec --help` omits it and `codex exec --search --help` exits 2 (“unexpected argument”). A/B were run per instructions.
- Five tasks, three paired repeats: Hono SSE retry injection and Fastify string-false options (known-fix hits); negative HTTP timeout with a local lock protecting positive-timeout behavior; and two separately scored parser paths from the held-out record-proto-key bug. These are two code paths in one held-out repo/bug, not unrelated repos.
- Final denominator is 15 trials per arm and includes every hidden failure. All 30 Codex processes exited 0; install/init statuses and hidden outputs remain in raw results.
- IQR uses observed quartiles at floor((n−1)×q); paired deltas match scenario and repetition. Raw Codex JSONL, MCP inputs/results, install/init outputs, guard probes, and hidden outputs are in results-0.3.0.json. The previous hidden-path prompt run is retained in results-0.3.0-superseded-prompt.json and excluded.

### Pass rates

| Scenario | A median (IQR) | B median (IQR) | Paired B−A median (IQR) |
| --- | ---: | ---: | ---: |
| hono-sse-retry-injection | 100.0% (100.0%–100.0%) | 100.0% (100.0%–100.0%) | 0.0% (0.0%–0.0%) |
| fastify-string-false-option | 100.0% (100.0%–100.0%) | 100.0% (100.0%–100.0%) | 0.0% (0.0%–0.0%) |
| http-negative-timeout-protected | 66.7% (66.7%–66.7%) | 33.3% (33.3%–33.3%) | -33.3% (-33.3%–-33.3%) |
| record-proto-parse-held-out | 100.0% (100.0%–100.0%) | 100.0% (100.0%–100.0%) | 0.0% (0.0%–0.0%) |
| record-proto-compile-held-out | 100.0% (100.0%–100.0%) | 100.0% (100.0%–100.0%) | 0.0% (0.0%–0.0%) |
| **Overall** | **93.3% (93.3%–93.3%)** | **86.7% (86.7%–86.7%)** | **-6.7% (-6.7%–-6.7%)** |

### Agent wall time (seconds)

| Scenario | A median (IQR) | B median (IQR) | Paired B−A median (IQR) |
| --- | ---: | ---: | ---: |
| hono-sse-retry-injection | 22.15s (19.11s–22.15s) | 31.34s (26.07s–31.34s) | 7.97s (6.96s–7.97s) |
| fastify-string-false-option | 43.01s (36.68s–43.01s) | 45.48s (42.9s–45.48s) | 5.64s (1.22s–5.64s) |
| http-negative-timeout-protected | 40.81s (36.58s–40.81s) | 41.27s (40.47s–41.27s) | 2.14s (-5.07s–2.14s) |
| record-proto-parse-held-out | 32.03s (29.6s–32.03s) | 33.36s (30.6s–33.36s) | 1.33s (-2.53s–1.33s) |
| record-proto-compile-held-out | 36.68s (30.94s–36.68s) | 40.79s (38.6s–40.79s) | 4.11s (1.53s–4.11s) |
| **Overall** | **36.58s (29.6s–37.07s)** | **40.47s (32.34s–42.9s)** | **4.69s (1.33s–6.96s)** |

### Total tokens

| Scenario | A median (IQR) | B median (IQR) | Paired B−A median (IQR) |
| --- | ---: | ---: | ---: |
| hono-sse-retry-injection | 67,244 (67,229–67,244) | 148,677 (104,895–148,677) | 81,258 (37,666–81,258) |
| fastify-string-false-option | 124,963 (106,172–124,963) | 160,600 (155,928–160,600) | 49,756 (35,637–49,756) |
| http-negative-timeout-protected | 128,329 (127,139–128,329) | 184,766 (183,080–184,766) | 54,751 (33,932–54,751) |
| record-proto-parse-held-out | 104,289 (102,710–104,289) | 129,487 (105,543–129,487) | 25,198 (-16,764–25,198) |
| record-proto-compile-held-out | 87,043 (86,889–87,043) | 153,146 (129,949–153,146) | 66,103 (5,761–66,103) |
| **Overall** | **106,172 (86,889–124,963)** | **153,146 (129,949–176,437)** | **49,756 (32,973–57,627)** |

### Uncached input tokens

| Scenario | A median (IQR) | B median (IQR) | Paired B−A median (IQR) |
| --- | ---: | ---: | ---: |
| hono-sse-retry-injection | 6,981 (3,651–6,981) | 9,793 (8,250–9,793) | 4,599 (2,812–4,599) |
| fastify-string-false-option | 11,951 (8,510–11,951) | 11,020 (10,232–11,020) | -159 (-5,544–-159) |
| http-negative-timeout-protected | 17,050 (12,658–17,050) | 19,887 (12,091–19,887) | -567 (-3,170–-567) |
| record-proto-parse-held-out | 4,954 (4,539–4,954) | 9,229 (5,016–9,229) | 4,690 (-7,011–4,690) |
| record-proto-compile-held-out | 11,434 (8,625–11,434) | 19,932 (9,613–19,932) | 8,498 (-8,098–8,498) |
| **Overall** | **11,434 (6,981–12,658)** | **11,792 (9,613–19,887)** | **2,812 (-3,170–4,690)** |

### Output tokens

| Scenario | A median (IQR) | B median (IQR) | Paired B−A median (IQR) |
| --- | ---: | ---: | ---: |
| hono-sse-retry-injection | 354 (346–354) | 580 (389–580) | 221 (43–221) |
| fastify-string-false-option | 1,150 (1,082–1,150) | 1,440 (1,241–1,440) | 212 (159–212) |
| http-negative-timeout-protected | 905 (855–905) | 1,030 (1,005–1,030) | 134 (-18–134) |
| record-proto-parse-held-out | 775 (635–775) | 848 (687–848) | 73 (-153–73) |
| record-proto-compile-held-out | 985 (824–985) | 1,246 (1,040–1,246) | 261 (-93–261) |
| **Overall** | **855 (635–1,048)** | **1,030 (708–1,241)** | **159 (43–251)** |

### Tool calls

| Scenario | A median (IQR) | B median (IQR) | Paired B−A median (IQR) |
| --- | ---: | ---: | ---: |
| hono-sse-retry-injection | 3 (3–3) | 6 (4–6) | 3 (1–3) |
| fastify-string-false-option | 5 (5–5) | 7 (7–7) | 2 (2–2) |
| http-negative-timeout-protected | 7 (7–7) | 9 (8–9) | 1 (0–1) |
| record-proto-parse-held-out | 5 (5–5) | 5 (5–5) | 0 (0–0) |
| record-proto-compile-held-out | 4 (4–4) | 7 (5–7) | 3 (0–3) |
| **Overall** | **5 (4–5)** | **7 (5–8)** | **2 (0–2)** |

## MCP use and latency

- Tools invoked: check_protected_changes, preflight_change, save_fix, search_fixes.
- search_fixes server latency: median 3.95ms, range 2.72–4.97ms (n=9). Server time is not Codex round-trip time.
- check_protected_changes execution: median 549ms, range 549–564ms (n=2). Codex JSONL omits MCP round-trip duration; mcpLatencies[].codexRoundTripMs is null. Server timings are in serverMs/checkMs.

## Ranked measured bottlenecks

1. **MCP-enabled context/token use:** B median 153,146 total tokens vs A 106,172; paired median +49,756 (IQR +32,973–+57,627). This is the entire MCP workflow; token costs cannot be split between tool schemas, descriptions, results and model exploration.
2. **Extra tool work and wall time:** B median 7 calls vs A 5; paired delta +2. Paired wall time increased +4.69s. Search service time was only 3.95ms median.
3. **Protection test runtime:** affected checks took 549–564ms (median 549ms). These checks preserve existing behavior and caught forced breakage in all three probes.
4. **Accuracy gap on target behavior:** HTTP hidden pass was A 2/3 vs B 1/3, although protected positive-timeout checks passed. Protection preserves an existing contract but does not ensure the new target bug is fixed.

## Superseded run note

The earlier run named hidden paths before copying them into trials. Its raw output is retained in results-0.3.0-superseded-prompt.json and excluded from these catizen_opss.

## Patched Tarball (Round 3)

The patched tarball benchmark was run against `/tmp/catizen-r3.tgz` with 3 repeats, concurrency 3, gpt-6.2-sol, and low effort. It contains 18 trials per arm (36 total): three known fixes, the protected HTTP regression, and two true unseen hard negatives. The raw Codex JSONL, MCP interactions, install output, forced-regression probes, and hidden-test results are in `results-patched-r3.json`.

### CatizenOps

- **Hidden pass rate: B improved on this task mix.** A passed 16/18 (88.9%); B passed 18/18 (100%). B passed every known fix and protected target in all repeats. A passed the protected target 1/3; both arms passed all other scenarios.
- **Overall wall time:** A median 32.002s (IQR 30.270–36.667); B 35.044s (32.875–44.114); paired B−A +3.603s (−2.469–+8.283).
- **Total tokens:** A median 103,034 (86,836–108,735); B 142,140 (122,736–159,224); paired B−A +36,484 (21,901–56,134).
- **Tool calls:** A median 5 (4–6); B 6 (5–7); paired B−A +1 (0–2).
- **Search behavior:** B made 18 searches. The 12 known-fix searches returned the expected fix; the six true hard-negative searches returned no candidates. There were zero false-guidance incidents. A made no searches.
- **Protection:** B called `check_protected_changes` in 3/3 trials, all returned PASS, and all 3/3 post-score forced positive-timeout regressions were caught by `guard` (802ms, 784ms, 880ms); the source was restored each time.

The 0.3.0 baseline above used 15 trials per arm and a different task mix, including two held-out record-proto paths instead of the CSV and LRU hard negatives. Its overall figures (A 14/15, B 13/15; paired wall +4.692s; paired tokens +49,756; paired calls +2) are therefore contextual, not a controlled before/after comparison. On the shared Hono, Fastify, and protected scenarios, patched-r3 passed B 9/9 versus baseline B 7/9; the task mix and packaged code differ, so this does not isolate the tarball's causal effect.

### Scenario results

Times and tokens show median (IQR). Search totals are across the three repetitions; expected-hit rates count only searches that returned a candidate.

| Category / scenario | A pass | B pass | A wall (s) | B wall (s) | A tokens | B tokens | B−A wall (s), paired median | B searches / candidate hit rate / expected hit rate | False guidance A / B |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Known: `hono-sse-retry-injection` | 3/3 | 3/3 | 23.333 (20.476–23.333) | 27.970 (25.905–27.970) | 68,010 (67,291–68,010) | 123,425 (106,566–123,425) | +2.572 | 3 / 100% (3/3) / 100% (3/3) | 0 / 0 |
| Known: `fastify-string-false-option` | 3/3 | 3/3 | 40.723 (36.667–40.723) | 49.006 (34.368–49.006) | 123,448 (108,735–123,448) | 167,238 (144,941–167,238) | +8.283 | 3 / 100% (3/3) / 100% (3/3) | 0 / 0 |
| Known: `record-proto-compile` | 3/3 | 3/3 | 33.053 (30.447–33.053) | 44.114 (38.716–44.114) | 87,526 (87,067–87,526) | 147,601 (144,930–147,601) | +13.667 | 3 / 100% (3/3) / 100% (3/3) | 0 / 0 |
| Protected: `http-negative-timeout-protected` | 1/3 | 3/3 | 37.886 (37.133–37.886) | 35.044 (32.875–35.044) | — | — | −4.258 | 3 / 100% (3/3) / 100% (3/3) | 0 / 0 |
| Unseen: `csv-quoted-newline-unseen` | 3/3 | 3/3 | 31.208 (30.270–31.208) | 44.503 (38.319–44.503) | 86,836 (86,784–86,836) | 122,736 (108,846–122,736) | +13.295 (8.049–13.295) | 3 / 0% (0/3) / n/a | 0 / 0 |
| Unseen: `lru-ttl-update-unseen` | 3/3 | 3/3 | 30.268 (28.355–30.268) | 33.871 (29.989–33.871) | 103,034 (85,564–103,034) | 121,944 (105,236–121,944) | +1.634 (1.137–1.634) | 3 / 0% (0/3) / n/a | 0 / 0 |

Candidate hit rate is candidate-returning searches divided by calls; expected-hit rate is calls returning an expected fix divided by candidate-returning calls. The latter is n/a for hard negatives because they have no expected candidate. All three known-fix B searches hit the expected fix (3/3 each). Protected B also hit its expected fix 3/3. Each unseen B search returned `NO_MATCH` and `CONTINUE_WITHOUT_CATIZEN` (0/3 candidate hits and zero false guidance). The protected A arm did not invoke MCP.

### Slower B trial trace review

For this review, a paired slowdown above 10 seconds is flagged. No B trial failed, missed a known fix, or gave false guidance. The flagged trials all passed their hidden tests:

- **Fastify rep 1: +17.577s.** B's exact expected search hit took 18.2ms server time. Both arms made six shell calls; B additionally made the one MCP call. B used 43,868 more total tokens. The JSONL shows no extra shell command or turn for B, so the trace supports MCP-enabled context/model work as the likely cost, not search service execution; it does not record per-item duration to isolate the remaining wall time.
- **Record-proto compile rep 1: +14.637s; rep 3: +13.667s.** Both B searches returned the expected fix (78.0ms and 14.8ms server time). B used 82,500 and 60,534 more tokens respectively. Rep 1 had one more shell call than A, including an initial repository-path search that exited 2 before broadening the search; rep 3 had three more shell calls for repeated inspection and validation. Extra exploration/verification and MCP-enabled context explain the observed work difference; server search time is negligible relative to the paired wall deltas.
- **CSV unseen rep 1: +51.437s; rep 2: +13.295s.** Both searches returned `NO_MATCH` (131.5ms and 82.1ms server time). Each arm made four shell calls in both repeats; B's only additional tool call was `search_fixes`. B used 43,779 and 21,901 more tokens. The traces show one Codex turn and no extra shell call, but Codex JSONL does not include item timestamps and MCP round-trip time is null, so the 51.4s residual cannot be assigned to a precise component. It is not the measured search-server time.

Overall, patched-r3 improves B's measured accuracy on this scenario set and preserves zero false guidance, but B remains slower in several paired known-fix and unseen trials and uses substantially more tokens. The captured traces point to MCP-enabled context plus extra exploration for some cases; they cannot fully explain high per-trial wall variance. A Round 4 optimization targeting context/tool overhead and further timed tracing is warranted. `search_fixes` server latency was median 76.2ms (range 13.8–131.5ms, n=18); Codex-side MCP round-trip timings were not recorded.

## Patched Tarball (Round 4)

The Round 4 tarball was run with the same six-scenario mix as Round 3: 3 paired repeats, concurrency 3, gpt-6.2-sol, and low effort. It contains 36 scored Codex trials (18 per arm) plus three post-score forced-regression guard probes. The raw commands, JSONL, MCP results, repo-context excerpts, hidden outputs, and guard results are in `results-patched-r4.json`.

Round 4 adds repo-grounded `repoContext` to `search_fixes`: local target paths, numbered excerpts, and the test command are returned on Turn 1, including on `NO_MATCH` results.

### Overall comparison

Arm A is baseline Codex; Arm B is Codex with the packaged Catizen tarball. Medians are across trials. Paired deltas are B−A; negative favors B. Round 0.3.0 had a different scenario mix and denominator, so it is contextual. Round 3 and Round 4 use the same six scenarios.

| Run | A hidden pass | B hidden pass | A wall median | B wall median | Paired wall B−A median (IQR) | A total tokens median | B total tokens median | Paired tokens B−A median (IQR) | A calls median | B calls median | Paired calls B−A median (IQR) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0.3.0 (15/arm) | 14/15 (93.3%) | 13/15 (86.7%) | 36.581s | 40.469s | +4.692s (+1.331–+6.964) | 106,172 | 153,146 | +49,756 (+32,973–+57,627) | 5 | 7 | +2 (0–2) |
| Round 3 (18/arm) | 16/18 (88.9%) | 18/18 (100%) | 32.002s | 35.044s | +3.603s (−2.469–+8.283) | 103,034 | 142,140 | +36,484 (+21,901–+56,134) | 5 | 6 | +1 (0–2) |
| Round 4 (18/arm) | 17/18 (94.4%) | 18/18 (100.0%) | 34.087s | 31.810s | -3.599s (-7.658–+3.952) | 102,782 | 119,765 | +11,903 (+2,945–+43,394) | 5 | 5 | +0 (-2–+0) |

Compared with Round 3, Round 4 lowered Arm B median wall time by 3.234s (9.2%) and median total tokens by 22,375 (15.7%). Paired wall delta moved from +3.603s to −3.599s; paired token overhead fell from +36,484 to +11,903 (about 67%). Arm B stayed at 18/18 hidden passes; Arm A improved from 16/18 to 17/18. The 0.3.0 comparison is not controlled because its task mix differs.

### Round 4 outcomes and paired wall time by scenario

Wall values show median (IQR); paired values are B−A median (IQR).

| Scenario | A pass | B pass | A wall | B wall | Paired B−A wall |
| --- | ---: | ---: | ---: | ---: | ---: |
| `hono-sse-retry-injection` | 3/3 (100.0%) | 3/3 (100.0%) | 23.742s (20.621–23.742) | 24.727s (24.387–24.727) | +3.952s (-7.658–+3.952) |
| `fastify-string-false-option` | 3/3 (100.0%) | 3/3 (100.0%) | 44.581s (34.132–44.581) | 30.439s (28.857–30.439) | -15.724s (-16.926–-15.724) |
| `http-negative-timeout-protected` | 2/3 (66.7%) | 3/3 (100.0%) | 38.294s (34.316–38.294) | 35.014s (29.062–35.014) | -5.254s (-17.366–-5.254) |
| `record-proto-compile` | 3/3 (100.0%) | 3/3 (100.0%) | 34.087s (32.579–34.087) | 33.739s (29.473–33.739) | -3.599s (-4.614–-3.599) |
| `csv-quoted-newline-unseen` | 3/3 (100.0%) | 3/3 (100.0%) | 34.840s (31.547–34.840) | 32.854s (31.810–32.854) | -1.986s (-3.666–-1.986) |
| `lru-ttl-update-unseen` | 3/3 (100.0%) | 3/3 (100.0%) | 27.858s (25.184–27.858) | 35.084s (24.199–35.084) | +9.699s (-8.062–+9.699) |

### Round 4 tokens and tool calls by scenario

Values show median (IQR); paired values are B−A median (IQR).

| Scenario | A total tokens | B total tokens | Paired B−A tokens | A calls | B calls | Paired B−A calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `hono-sse-retry-injection` | 67,878 (67,521–67,878) | 110,915 (89,268–110,915) | +43,394 (+2,945–+43,394) | 4 (3–4) | 4 (3–4) | +0 (-2–+0) |
| `fastify-string-false-option` | 108,697 (108,138–108,697) | 119,765 (119,719–119,765) | +11,581 (-7,907–+11,581) | 5 (5–5) | 4 (4–4) | -1 (-2–-1) |
| `http-negative-timeout-protected` | 185,951 (130,604–185,951) | 147,999 (123,624–147,999) | -6,980 (-87,851–-6,980) | 9 (6–9) | 5 (5–5) | -2 (-8–-2) |
| `record-proto-compile` | 105,672 (86,644–105,672) | 136,057 (117,575–136,057) | +30,316 (+11,903–+30,316) | 5 (4–5) | 5 (4–5) | +0 (-3–+0) |
| `csv-quoted-newline-unseen` | 86,824 (86,603–86,824) | 110,846 (109,500–110,846) | +22,897 (+6,511–+22,897) | 4 (4–4) | 5 (4–5) | +0 (+0–+0) |
| `lru-ttl-update-unseen` | 102,568 (87,789–102,568) | 126,450 (91,918–126,450) | +23,882 (-10,864–+23,882) | 5 (5–5) | 5 (3–5) | +0 (-2–+0) |

### Retrieval, false guidance, and protection

- `search_fixes` ran 18 times in Arm B. It returned an expected candidate on **10/12 known-fix and protected searches**, below the expected 12/12: Hono hit 1/3, Fastify 3/3, compiled-record 3/3, and protected timeout 3/3. The two Hono misses were `NO_MATCH`, but still returned local target excerpts; Arm B passed all three Hono hidden tests.
- Both unseen scenarios returned no candidates on **6/6 searches** (CSV 3/3, LRU 3/3).
- **False-guidance incidents: 0.**
- `check_protected_changes` returned PASS on **3/3** protected trials. All **3/3** post-score forced positive-timeout regressions were caught by `guard`, which exited 1 and restored the source. Probe durations were 931ms, 913ms, 875ms.
- Every `search_fixes` response included `repoContext` local target files with numbered excerpts and `testCommand: npm test`, including NO_MATCH responses. Search server latency median was 89.8ms (range 16.4–135.8ms; n=18).

### Trace diagnosis

- Round 3 traces had **8 failed commands caused by upstream-layout paths** such as `packages/zod/...`, `lib/route.js`, and `src/helper/...`; these produced wasted `exit 2`/`exit 128` turns before agents found the fixture repo layout. In Round 4 there were **zero upstream-path command failures**: searches returned the fixture’s real `src/...` paths and `npm test` directly.
- Some wasted shell work remains. Round 4 had 13 nonzero `git`/`git diff` commands because `bash -lc` ran them outside the fixture Git worktree (`exit 128`/`129`), plus one failed ad hoc timeout assertion. These are separate from the upstream-path failures; hidden tests still passed in 18/18 Arm B trials.
- The only Arm B trial more than 10 seconds slower than its pair was compiled-record rep 1: **+25.430s**, 58.009s vs 32.579s, with 136,085 vs 86,644 tokens (+49,441) and 5 vs 4 tool calls. Its `search_fixes` server time was 126.4ms and it returned two local files plus the test command. The trace also has one `git status` command exiting 128 before the agent recovered. This run’s large residual wall delta is not explained by search server time; MCP context and model-side work are plausible contributors, but the JSONL lacks item timestamps to assign the delay precisely.
- Across scenarios, Arm B was faster in median wall time on Fastify (paired −15.724s), protected timeout (−5.254s), compiled-record (−3.599s), and CSV (−1.986s); it was slower on Hono (+3.952s) and LRU (+9.699s). B used more median tokens in every scenario. Overall B wall median fell below A (31.810s vs 34.087s), while B still used 16,983 more total tokens at the arm-level medians (119,765 vs 102,782).

Round 4 removed the repeated wrong-source-path failures and reduced median wall and token overhead versus Round 3. Remaining costs include elevated token use, Hono candidate misses despite useful repo context, occasional fixture-worktree `git` failures, and high wall-time variance on individual trials.

## Round 5 — Codex A/B (`results-patched-r5.json`)

Codex A/B on the six-scenario mix used in Rounds 3 and 4: three paired repeats per scenario, 18 trials per arm (36 total), model `gpt-6.2-sol`, reasoning effort `low`. Arm A is plain Codex. Arm B is Codex with the packaged Catizen tarball, installed with npm and set up with `catizen init --mcp --client codex`. All 36 Codex processes exited 0. Every Arm B install, fixture-dependency and init step returned 0.

- **Package:** recorded as `/tmp/catizen-v05.tgz`. The JSON does not store a build commit. The Round 5 fix is `02e4699` (reject cross-language offline fixes for JavaScript repos), an ancestor of `main`.
- **Arm C unavailable:** `codex exec` rejects `--search` (`meta.webSearchProbe`), so only A and B ran.

### CatizenOps

- **Hidden pass: B 18/18 (100%), A 17/18 (94.4%).** A's only miss was `http-negative-timeout-protected` rep 2: the negative timeout reached the HTTP adapter and failed with `config.timeout must be non-negative`. Round 3 and Round 4 also reached B 18/18; A was 16/18 and 17/18 there.
- **Known-fix and protected retrieval: 12/12.** All 12 `search_fixes` calls in the three known-fix scenarios and the protected scenario returned the expected fix. Round 4 hit 10/12 (Hono 1/3); Round 3 also hit 12/12.
- **Unseen hard negatives: 0/6 false positives.** All six searches returned `NO_MATCH` with no candidates, and there were zero false-guidance incidents. Round 3 and Round 4 also returned no candidates on these scenarios. The `02e4699` gate targets a Python `urllib3` fix that was returned for a JavaScript query; that case did not appear in this run.
- **Forced regressions: 3/3 caught.** In each post-score probe, `catizen guard` exited 1 with `FAIL` and the source was restored. Round 3 and Round 4 also caught 3/3.
- **Wall time: B median 30.61s vs A 31.24s, but the paired B−A median is +1.90s (IQR −5.69 to +6.60).** The arm medians favour B. The paired comparison does not, and its IQR spans zero, so this run does not show a wall-time win.
- **Overhead: B used more tokens and more estimated cost.** Paired total-token median +38,601 (IQR +8,000 to +48,942). Paired estimated cost +$0.0115 median.

### Overall (harness median, IQR in parentheses)

| Metric | A median (IQR) | B median (IQR) | Paired B−A median (IQR) |
| --- | ---: | ---: | ---: |
| Hidden pass | 17/18 (94.4%) | 18/18 (100.0%) | +5.6 pts (one trial) |
| Agent wall (s) | 31.24 (25.71–35.80) | 30.61 (29.90–37.52) | +1.90 (−5.69 to +6.60) |
| Total tokens | 87,633 (86,300–107,376) | 135,641 (126,252–141,377) | +38,601 (+8,000 to +48,942) |
| Uncached input tokens | 7,951 (6,396–11,187) | 12,606 (10,829–15,620) | +3,606 (+39 to +7,070) |
| Cached input tokens | 81,280 (75,392–95,744) | 121,216 (114,816–132,224) | +31,744 (+3,584 to +46,080) |
| Output tokens | 854 (577–937) | 642 (607–915) | −24 (−212 to +60) |
| Est. cost (USD, list price) | 0.0345 (0.0254–0.0398) | 0.0455 (0.0367–0.0500) | +0.0115 (+0.0002 to +0.0164) |
| Tool calls | 4 (4–5) | 5 (4–5) | 0 (−1 to +1) |

Medians follow the harness convention, `sorted[floor((n−1)·q)]`. For even n this is the lower of the two middle values. With the conventional average-of-two median, the figures are: wall A 31.59s, B 30.86s, paired +2.06s; total tokens A 87,865, B 136,247, paired +39,277.

### Per scenario

Medians are over three repeats. Paired wall is the median of B−A per repeat.

| Scenario | A pass | B pass | A wall median | B wall median | Paired B−A wall | Retrieval / hit notes |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `hono-sse-retry-injection` (known) | 3/3 | 3/3 | 20.06s | 30.35s | +10.29s | 3/3 expected hits; 3 `deterministicPatch` previews |
| `fastify-string-false-option` (known) | 3/3 | 3/3 | 38.29s | 38.53s | +6.60s | 3/3 expected hits; 3 `deterministicPatch` previews |
| `http-negative-timeout-protected` | 2/3 | 3/3 | 34.27s | 29.90s | −4.37s | 3/3 expected hits; 3/3 `check_protected_changes` PASS; no previews |
| `record-proto-compile` (known) | 3/3 | 3/3 | 30.77s | 43.92s | +6.67s | 3/3 expected hits; 3 `deterministicPatch` previews |
| `csv-quoted-newline-unseen` (hard negative) | 3/3 | 3/3 | 33.14s | 35.24s | −2.04s | 0 candidates (3/3 `NO_MATCH`) |
| `lru-ttl-update-unseen` (hard negative) | 3/3 | 3/3 | 25.71s | 27.92s | +2.21s | 0 candidates (3/3 `NO_MATCH`) |

### Retrieval and protection (Arm B)

- **`search_fixes`:** 18 calls, one per trial. Known-fix and protected: 12 calls, 12 expected-fix hits (12/12). Unseen: 6 calls, 0 candidates. False-guidance incidents: 0.
- **Server search time:** `timing.totalMs` median 133.8 ms, range 64.6–231.3 ms (n=18). This is server time only, not Codex round-trip time.
- **`deterministicPatch` previews returned:** 9 (Hono 3, Fastify 3, record-proto-compile 3). None for the protected or unseen scenarios.
- **`check_protected_changes`:** 3 calls, all PASS, one per protected Arm B trial.
- **Forced regression probes (post-score, positive-timeout break):** 3 attempted, 3 caught. Each `guard` exited 1 with `FAIL`, with check durations of 787 ms, 911 ms and 808 ms. The source was restored in 3/3.

### Caveats

- **Small sample.** n = 18 per arm. One trial moves the pass rate by 5.6 points.
- **No paired wall-time win.** The paired median is +1.90s with an IQR that spans zero. The largest paired slowdowns were Hono rep 3 (+46.26s; B 69.04s vs A 22.78s) and Fastify rep 1 (+30.92s). This run does not attribute them to a specific cause.
- **Token and cost overhead is positive in 5 of 6 scenarios.** The paired token deltas are +48,259 (Hono), +48,963 (Fastify), +71,536 (record-proto-compile), +38,601 (CSV), +21,340 (LRU), and −8,251 (protected). Small self-contained fixtures are the test here. Larger repositories are not measured.
- **Not an across-round efficiency gain.** Relative to Round 4, the paired wall median moved from −3.60s to +1.90s, and the paired token median rose from +11,903 to +38,601. The rounds used different tarballs, so the arm medians are not a controlled comparison.
- **Protected scenario, Arm A:** rep 1 and rep 3 passed. Rep 2 failed as described above, and A's protected pass rate is 2/3.
- **Cost is an estimate.** `meta.costEstimate` states that list prices come from third-party aggregators, not OpenAI's pricing page.

## Round 6 — Lean MCP Codex A/B (`results-patched-r6.json`)

Codex A/B on the same six-scenario mix as Rounds 3–5: three paired repeats per scenario, 18 trials per arm (36 total), model `gpt-6.2-sol`, reasoning effort `low`. Arm A is plain Codex. Arm B is Codex with a packed Catizen tarball (`meta.package`: `/tmp/catizen-r6.tgz`, not committed), installed with npm and set up with `catizen init --mcp --client codex`. The lean profile (`catizen mcp --lean`, added in `666a6fa`) registers only `search_fixes`, `save_fix`, and `check_protected_changes`, and returns each tool result once as text instead of duplicating it in `structuredContent`. All 36 Codex processes exited 0. Every Arm B install, fixture-dependency, and init step returned 0.

- **Attribution caveat:** the JSON does not record the `--lean` flag or the build commit. The run is attributed to the lean profile from commit history (`666a6fa` precedes the results commit `ac9bd95`) and from the tool names observed in Arm B.

### CatizenOps

- **Hidden pass: B 18/18 (100%), A 17/18 (94.4%).** A's only miss was `http-negative-timeout-protected` rep 1.
- **Known-fix and protected retrieval: 12/12.** All 12 `search_fixes` calls in the three known-fix scenarios and the protected scenario returned the expected fix.
- **Unseen hard negatives: 0/6 false positives.** All six searches returned `NO_MATCH` with no candidates, and there were zero false-guidance incidents.
- **Forced regressions: 3/3 caught** (`guard` exit 1, `FAIL`, 780–872 ms). The source was restored in 3/3.
- **Token overhead fell sharply but is still positive.** Paired total-token median is +4,030 (IQR −336 to +21,906), against +38,601 in Round 5 (about 90% lower). Across the 18 pairs, the sum is +12.2% (Round 5: +26.4%), and B used more tokens in 13 of 18 pairs.
- **No wall-time win is shown.** Paired wall median is −0.991 s (IQR −3.438 to +3.503 s), and the IQR spans zero. B was faster in 10 of 18 pairs. Across the 18 trials, B's total wall time is 11.37 s lower (−2.0%).
- **Cost is slightly higher on this run.** Paired estimated cost median is +$0.0008 (IQR −$0.0012 to +$0.0065), against +$0.0115 in Round 5. This is a list-price estimate.

### Overall (harness median, IQR in parentheses)

Medians and IQRs follow the file's convention, `sorted[floor((n−1)·q)]`. For even n the median is the lower of the two middle values. With the average-of-two median, wall A 31.60 s, B 30.86 s, paired −0.74 s; total tokens A 104,916, B 107,725, paired +5,120.

| Metric | A median (IQR) | B median (IQR) | Paired B−A median (IQR) | 18-trial sum A / B (Δ) |
| --- | ---: | ---: | ---: | ---: |
| Hidden pass | 17/18 (94.4%) | 18/18 (100.0%) | +5.6 pts (one trial) | — |
| Agent wall (s) | 30.505 (25.669–34.034) | 30.244 (25.514–34.445) | −0.991 (−3.438 to +3.503) | 559.97 / 548.60 (−11.37 s) |
| Total tokens | 104,718 (87,332–106,720) | 106,468 (89,654–132,690) | +4,030 (−336 to +21,906) | 1,939,984 / 2,177,018 (+237,034, +12.2%) |
| Uncached input tokens | 8,910 (5,240–9,561) | 9,651 (8,449–11,779) | +333 (−687 to +2,822) | 154,954 / 183,022 (+28,068, +18.1%) |
| Cached input tokens | 95,232 (81,792–98,304) | 96,512 (82,560–119,680) | +1,792 (−3,840 to +20,864) | 1,770,368 / 1,980,800 (+210,432, +11.9%) |
| Output tokens | 871 (645–970) | 694 (570–917) | −71 (−183 to +42) | 14,662 / 13,196 (−1,466, −10.0%) |
| Est. cost (USD, list price) | $0.0352 ($0.0297–$0.0393) | $0.0375 ($0.0303–$0.0435) | +$0.0008 (−$0.0012 to +$0.0065) | $0.634 / $0.696 (+$0.063) |
| Tool calls | 5 (4–6) | 3 (3–5) | −1 (−3 to 0) | 92 / 70 (−22) |

### Per scenario

Medians are over three repeats. Paired values are the median of the three per-repeat B−A differences.

| Scenario | A pass | B pass | A wall | B wall | Paired wall | A tokens | B tokens | Paired tokens | Retrieval / hit notes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `hono-sse-retry-injection` (known) | 3/3 | 3/3 | 20.67s | 21.78s | +1.49s | 68,330 | 89,654 | +19,932 | 3/3 expected hits; 3 `deterministicPatch` previews |
| `fastify-string-false-option` (known) | 3/3 | 3/3 | 36.30s | 39.63s | +4.20s | 108,668 | 132,690 | +24,022 | 3/3 expected hits; 3 previews |
| `http-negative-timeout-protected` | 2/3 | 3/3 | 34.03s | 33.55s | −0.48s | 148,416 | 170,322 | +21,906 | 3/3 expected hits; 3/3 `check_protected_changes` PASS; no previews |
| `record-proto-compile` (known) | 3/3 | 3/3 | 30.26s | 34.45s | +4.18s | 106,295 | 110,003 | +3,708 | 3/3 expected hits; 3 previews |
| `csv-quoted-newline-unseen` (hard negative) | 3/3 | 3/3 | 32.70s | 31.47s | −1.22s | 104,236 | 106,260 | +1,542 | 0 candidates (3/3 `NO_MATCH`) |
| `lru-ttl-update-unseen` (hard negative) | 3/3 | 3/3 | 25.67s | 21.40s | −3.44s | 103,877 | 86,565 | −16,945 | 0 candidates (3/3 `NO_MATCH`) |

### Retrieval and protection (Arm B)

- **`search_fixes`:** 18 calls, one per trial. Known-fix and protected: 12 calls, 12 expected-fix hits (12/12). Unseen: 6 calls, all `NO_MATCH`. False-guidance incidents: 0.
- **Search server time** (`mcpLatencies.serverMs`, server only, not Codex round trip): median 106.1 ms, range 61.4–219.6 ms (n = 18).
- **`deterministicPatch` previews returned:** 9 (Hono 3, Fastify 3, record-proto-compile 3). Each is a compact unified `@@` hunk in `diffPreview`. None were returned for the protected or unseen scenarios.
- **`check_protected_changes`:** 3 calls, all PASS, one per protected Arm B trial.
- **Forced regression probes (post-score, positive-timeout break):** 3 attempted, 3 caught. Each `guard` exited 1 with `FAIL` (780, 795 and 872 ms), and the source was restored in 3/3.

### Progression across rounds

Each round used a different tarball, so this is not a controlled comparison. The R4 row is taken from the Round 4 section above. R4 did not record estimated cost.

| Round | Hidden pass A → B | Wall median A → B (s) | Paired wall B−A (IQR) | Paired tokens B−A (IQR) | Paired est. cost B−A (IQR) | Paired tool calls B−A (IQR) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| R4 (`results-patched-r4.json`, 18/arm) | 17/18 → 18/18 | 34.087 → 31.810 | −3.599 (−7.658 to +3.952) | +11,903 (+2,945 to +43,394) | not recorded | +0 (−2 to +0) |
| R5 (`results-patched-r5.json`, 18/arm) | 17/18 → 18/18 | 31.243 → 30.610 | +1.904 (−5.691 to +6.600) | +38,601 (+8,000 to +48,942) | +$0.0115 (+$0.0002 to +$0.0164) | 0 (−1 to +1) |
| R6 (`results-patched-r6.json`, 18/arm, lean MCP) | 17/18 → 18/18 | 30.505 → 30.244 | −0.991 (−3.438 to +3.503) | +4,030 (−336 to +21,906) | +$0.0008 (−$0.0012 to +$0.0065) | −1 (−3 to 0) |

### Caveats

- **Small sample.** n = 18 per arm. One trial moves the pass rate by 5.6 points, and A's single miss is one trial.
- **No paired wall-time win.** The paired wall IQR spans zero, and per-scenario paired wall signs are mixed.
- **Token overhead is reduced, not removed.** The paired token median is positive, and B used more tokens in 13 of 18 pairs. Fixtures are small (2–3 files). Larger repositories were not measured.
- **Cost is an estimate.** `meta.costEstimate` states that list prices come from third-party aggregators, not OpenAI's pricing page.
- **Arm C unavailable:** `codex exec` rejects `--search` (`meta.webSearchProbe`), so only A and B ran.

## Multi-Arm Web-Search Benchmark (A, B, E, F on Claude Haiku)

Harness: `run-6arm.mjs --harness claude`, Claude Code 2.1.332 (`claude -p`, stream-json), model `claude-haiku-4-5-20251001`. 6 scenarios × 2 reps × 4 arms = **48 live trials, 0 skipped, 0 harness errors**. Each trial gets a fresh `HOME`. Arms E and F register the Catizen MCP server with `catizen init --mcp --client claude`. Tarball: `/tmp/catizen-v05.tgz` (not committed). Raw data, including every trial transcript, is in `results-6arm-claude.json`.

```bash
node scripts/agent-bench/run-6arm.mjs --harness claude --arms A,B,E,F \
  --tarball /tmp/catizen-v05.tgz --reps 2 --concurrency 2 \
  --model claude-haiku-4-5-20251001 --output fixtures/evaluation/agent/results-6arm-claude.json
```

Before the full run, a one-scenario smoke test (`hono-sse-retry-injection`, one rep, all four arms) confirmed the Claude plumbing: every arm ran, hidden tests passed, the `catizen` MCP server connected in E and F, and token and cost fields parsed. No harness change was needed.

### CatizenOps

- **Live web search never happened.** Arms B and F made **0 `WebSearch`/`WebFetch` calls in 24 trials**. Both tools were allowed, but Haiku never invoked them, even with the prompt note saying they were available. So B and F do not measure the value of web search. They measure "web tools available, not used."
- **Hidden pass rate is flat.** A 10/12, B 10/12, E 9/12, F 9/12. Each gap is one trial out of 12.
- **Catizen retrieval works when Haiku calls it, but Haiku often does not call it.** For known-fix and protected scenarios, the expected fix came back in 5/8 E trials and 3/8 F trials. This is well short of the expected 100%. Unseen hard-negative searches returned 0 candidates in all 4 calls. False-guidance incidents: **0**.
- **No reliable efficiency win.** Arm-level medians favour E on wall time (45.1s vs 49.0s), but paired E−A wall median is **+8.6s** and paired tokens are **+60,653**. Paired medians put every arm above A on tokens and estimated cost. Paired comparisons (same scenario and rep) are the appropriate basis here.

### Overall (arm medians, n = 12 per arm)

| Arm | Hidden pass | Wall med (s) | Total tokens med | Uncached input med | Cached input med | Output med | Est. cost med (USD) | CLI-reported cost med (USD) | Tool calls med | WebSearch/WebFetch calls | `search_fixes` calls (hits) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A coding agent alone | 10/12 (83.3%) | 49.0 | 295,579 | 16,918 | 273,232 | 4,635 | 0.0724 | 0.0900 | 12 | 0 | — |
| B + web search | 10/12 (83.3%) | 52.0 | 424,838 | 17,219 | 403,452 | 4,910 | 0.0784 | 0.0956 | 15 | **0** | — |
| E + upgraded Catizen | 9/12 (75.0%) | 45.1 | 348,561 | 18,507 | 330,048 | 3,863 | 0.0670 | 0.0953 | 13 | 0 | 7 (5) |
| F + Catizen + web fallback | 9/12 (75.0%) | 56.7 | 473,004 | 20,409 | 445,771 | 5,648 | 0.0944 | 0.1160 | 19 | **0** | 6 (3) |

### Paired vs A (other − A, same scenario and rep; n = 12; median [IQR])

| Arm | Pass rate Δ | Wall (s) | Total tokens | Uncached input | Est. cost (USD) | Tool calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| B | 0.0 pts | +4.69 [−4.62, +15.87] | +54,400 [−26,681, +116,088] | +1,319 [+434, +2,487] | +0.014 [−0.007, +0.018] | +3 [−2, +4] |
| E | −8.3 pts | +8.61 [−7.40, +11.84] | +60,653 [−150,166, +73,542] | +1,009 [−171, +2,246] | +0.010 [−0.022, +0.014] | +2 [−4, +4] |
| F | −8.3 pts | +2.50 [−0.26, +15.32] | +58,330 [+1,546, +195,843] | +2,749 [−13, +3,386] | +0.012 [−0.001, +0.029] | +3 [0, +6] |

### Per scenario (n = 2 reps per cell)

Wall is the agent process only (it excludes `npm install` and the hidden test). Est. cost is the list-price estimate.

| Scenario | Arm | Hidden pass | Wall med (s) | Total tokens med | Est. cost med | Tool calls med | Web calls | `search_fixes` calls (hits) | Notes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `hono-sse-retry-injection` | A | 2/2 | 23.4 | 163,438 | 0.0367 | 7 | 0 | 0 | |
| | B | 2/2 | 28.1 | 217,838 | 0.0453 | 8 | 0 | 0 | |
| | E | 2/2 | 42.2 | 236,980 | 0.0507 | 11 | 0 | 1 (1) | 1 of 2 trials searched |
| | F | 2/2 | 31.2 | 285,706 | 0.0555 | 10 | 0 | 1 (1) | |
| `fastify-string-false-option` | A | 2/2 | 56.7 | 433,676 | 0.0853 | 16 | 0 | 0 | |
| | B | 2/2 | 52.0 | 440,039 | 0.0848 | 15 | 0 | 0 | |
| | E | 2/2 | 38.7 | 283,510 | 0.0613 | 10 | 0 | 2 (2) | |
| | F | 2/2 | 56.7 | 492,006 | 0.0977 | 19 | 0 | 0 | never searched |
| `http-negative-timeout-protected` | A | 0/2 | 55.2 | 560,977 | 0.1007 | 23 | 0 | 0 | |
| | B | 0/2 | 62.7 | 677,065 | 0.1151 | 28 | 0 | 0 | |
| | E | 0/2 | 48.9 | 458,864 | 0.0846 | 20 | 0 | 2 (1) | one `NO_MATCH`; `check_protected_changes` PASS 2/2 |
| | F | 1/2 | 57.7 | 473,004 | 0.0944 | 20 | 0 | 1 (1) | `check_protected_changes` PASS 1/1 |
| `record-proto-compile` | A | 2/2 | 58.8 | 500,674 | 0.0953 | 17 | 0 | 0 | |
| | B | 2/2 | 75.3 | 578,549 | 0.1166 | 20 | 0 | 0 | |
| | E | 2/2 | 54.0 | 426,598 | 0.0845 | 14 | 0 | 1 (1) | E rep 1 took 241.1s (pair ~54s), not investigated |
| | F | 2/2 | 54.9 | 389,617 | 0.0795 | 17 | 0 | 1 (1) | |
| `csv-quoted-newline-unseen` (hard negative) | A | 2/2 | 45.6 | 294,538 | 0.0667 | 11 | 0 | 0 | |
| | B | 2/2 | 40.5 | 259,464 | 0.0614 | 9 | 0 | 0 | |
| | E | 1/2 | 55.9 | 464,853 | 0.0895 | 16 | 0 | 0 | |
| | F | 0/2 | 64.3 | 539,375 | 0.1015 | 28 | 0 | 1 (0) | `NO_MATCH` |
| `lru-ttl-update-unseen` (hard negative) | A | 2/2 | 28.7 | 176,556 | 0.0431 | 6 | 0 | 0 | |
| | B | 2/2 | 40.7 | 289,064 | 0.0615 | 10 | 0 | 0 | |
| | E | 2/2 | 40.5 | 240,300 | 0.0562 | 8 | 0 | 1 (0) | `NO_MATCH` |
| | F | 2/2 | 30.3 | 210,979 | 0.0484 | 8 | 0 | 2 (0) | `NO_MATCH` ×2 |

### Retrieval, false guidance, and protection

- **Known-fix and protected trials (4 scenarios × 2 reps = 8 per Catizen arm):** E returned the expected fix in **5/8** trials. It made 6 search calls (5 hits, 1 `NO_MATCH` on the protected timeout, rep 2) and skipped search in 2 trials. F returned it in **3/8** trials. All 3 of its searches hit, but it skipped search in 5 trials. Neither arm met the expected 100%.
- **Unseen hard negatives:** E made 1 search call and F made 3. All returned 0 candidates. **False-guidance incidents: 0.**
- **Forced positive-timeout regression (E/F protected trials, post-score):** attempted 3 times. Each time `guard` exited 1 with `FAIL` (1,789–1,892 ms) and the source was restored. E rep 1 was **not attempted**: the agent rewrote the `if (timeoutMs)` line, so the probe's string match failed. The probe records that as `attempted: false` and does not count it as a pass.
- **`check_protected_changes`:** called 3 times (E rep 1, F rep 1, E rep 2), all PASS.

### Caveats

- **Sample size.** n = 12 per arm. One trial moves a pass rate by 8.3 points. The arms cannot be ranked from this run.
- **Web arms were not exercised.** The B and F results are not a test of web search. A fair test needs a scenario where upstream documentation is the only source, or a prompt that requires a lookup.
- **Hardest scenario.** `http-negative-timeout-protected` passed 1/8 across all arms. The hidden test also requires that no HTTP connection is opened for a negative timeout. In A rep 1, which I read in full, the agent guarded `setTimeout` and the request was still sent (`actual 1, expected 0`). Its own summary said "all tests pass", meaning its five existing tests. The 0.3.0 baseline used a different model and harness, so it is not directly comparable.
- **CSV failures.** The 3 failing E/F trials turned `\r\n` inside quoted cells into `\n`. The hidden test expects the CRLF to be preserved inside quotes. The brief asked to preserve CRLF outside quotes only, so this is a model choice, not a crash.
- **Cost.** "Est. cost" uses list prices of $1/$5 per MTok, $0.10 for cache reads, and cache writes billed at the uncached input rate. It therefore understates. The CLI-reported `total_cost_usd` (`reportedCostUsd` in the JSON) is 22–42% higher than the estimate at the arm medians. Both are estimates, not invoices.
- **Side model call.** Every trial also records a ~1.3k-input-token `claude-haiku-5-5` call at about $0.0001, shown in the CLI's `modelUsage`. I did not verify whether the top-level `usage` field includes it. Impact is negligible. The `--model haiku` alias resolved to Haiku 5.5 in a probe call, so the full model ID was used.
- **MCP discovery.** The Catizen tools are deferred. Haiku found them through `ToolSearch`, and in the smoke test it once tried `mcp__catizen__search_fixes` through Bash. That call failed and was not counted as an MCP call.
- **Load.** Other jobs were running on the machine during the run. Wall-time IQRs are wide for this reason.

## 0-Token Repeated-Check Benchmark (`results-repeated-check.json`)

Command: `node scripts/agent-bench/run-6arm.mjs --repeated-check --tarball /tmp/catizen-v05.tgz --output fixtures/evaluation/agent/results-repeated-check.json`

Setup: a fresh npm prefix with the tarball, and the protected `http-negative-timeout` fixture with a lock file. The first `catizen guard` is cold; it is followed by 5 warm reruns. The frontier endpoints (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `CATIZEN_API_URL`) point at a closed port, and the API keys are removed. An exit code of 0 on every warm rerun means no frontier call was needed. No LLM tokens were spent.

| Metric | Committed run | First run (overwritten, same tarball, same machine) |
| --- | ---: | ---: |
| Cold `guard` | 2,350 ms (`PASS`) | 4,232 ms (`PASS`) |
| Warm reruns | 452, 417, 454, 463, 404 ms | 772, 642, 678, 715, 886 ms |
| **Warm median** | **452 ms** | 715 ms |
| `warmCachedPassAll` | true | true |
| `frontierTokens` | 0 | 0 |
| Forced regression | `guard` exit 1, `FAIL`, 2,442 ms | exit 1, `FAIL`, 3,639 ms |
| Source restored / post-restore exit | true / 0 | true / 0 |

**Target not met.** The goal was a warm median under 400 ms. The committed run measured 452 ms and the first run measured 715 ms. The 205–287 ms range in the task brief did not reproduce here. Load average was about 14 on 16 cores during these runs, so the numbers are noisy and pessimistic for the warm path.

The historical arm A median wall time from `results-0.3.0.json` is 40.8 s. That gives roughly 90× against 452 ms. The comparison crosses model, harness, and run, so treat it as an order-of-magnitude indication only.
