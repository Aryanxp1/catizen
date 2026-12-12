<div align="center">

<img src="assets/catizen-banner.svg" alt="CATIZEN — Unified Autonomous Engineering Engine" width="100%" />

<br />

[![CI](https://github.com/Aryanxp1/catizen/actions/workflows/ci.yml/badge.svg)](https://github.com/Aryanxp1/catizen/actions/workflows/ci.yml)
[![Verification](https://img.shields.io/badge/verification-9%2F9%20passing-22c55e?style=for-the-badge)](evidence/latest/summary.json)
[![Live Deployment](https://img.shields.io/badge/LIVE_DEMO-catizen--b4p7.onrender.com-eb4624?style=for-the-badge&logo=render&logoColor=white)](https://catizen-b4p7.onrender.com/)
[![Version](https://img.shields.io/badge/version-1.0.0-141418?style=for-the-badge)](pyproject.toml)
[![Author](https://img.shields.io/badge/author-Aryan_Vishwakarma-141418?style=for-the-badge)](LICENSE)
[![Track](https://img.shields.io/badge/Track_2-Agentic_Engineering-eb4624?style=for-the-badge)](#evaluation-criteria-evidence-matrix)
[![Python](https://img.shields.io/badge/Python-3.12%2B-3776AB?style=for-the-badge&logo=python&logoColor=white)](pyproject.toml)
[![TypeScript](https://img.shields.io/badge/Node-24%2B_%2F_TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](package.json)
[![License](https://img.shields.io/badge/License-MIT-22c55e?style=for-the-badge)](LICENSE)

**Live App:** [https://catizen-b4p7.onrender.com/](https://catizen-b4p7.onrender.com/) · **Judge Showcase:** [`/?view=showcase`](https://catizen-b4p7.onrender.com/?view=showcase) · **Interactive PPT Deck:** [`/?view=deck`](https://catizen-b4p7.onrender.com/?view=deck) · **Live Workbench:** [`/?view=workbench`](https://catizen-b4p7.onrender.com/?view=workbench)

**Tags:** `agentic-engineering` · `superlinked-sie` · `fix-memory` · `ci-gatekeeper` · `kubernetes-ops` · `fail-closed` · `conformal-diagnosis` · `sha256-audit` · `mcp`

</div>

---

## Executive Summary

**CATIZEN** is a unified autonomous engineering system built by **Aryan Vishwakarma** for **Track 2: Agentic Engineering**. Rather than spending expensive frontier LLM loops on repetitive triage, retrieval, log scrubbing, and safety checks, CATIZEN integrates **three complete, production-tested engineering subsystems** behind a single **5-stage fail-closed orchestrator**:

1. **CATIZEN Memory (`engines/memory/`)** — TypeScript monorepo providing L0–L3 hybrid bug-fix memory across **270+ open-source fixes** (`engines/memory/data/community-fixes.json`), root-cause applicability filtering, MCP tools (`engines/memory/packages/mcp/`), and Ed25519 lock-signed regression immunity (`engines/memory/packages/engine/src/lock-signing.ts`).
2. **CATIZEN CI (`engines/ci/`)** — Python agent providing regex + SIE PII/secret redaction (`engines/ci/src/catizen_ci/ingest/redact.py`), CI failure classification (`engines/ci/src/catizen_ci/triage/classifier.py`), hybrid dense+sparse code localisation (`engines/ci/src/catizen_ci/localise/retriever.py`), 3-layer tool-call Gatekeeper (`engines/ci/src/catizen_ci/gatekeeper/gate.py`), sandboxed pytest verification (`engines/ci/src/catizen_ci/sandbox/verifier.py`), and a tamper-evident SHA-256 hash-chained audit ledger (`engines/ci/src/catizen_ci/store/audit.py`).
3. **CATIZEN Ops (`engines/ops/`)** — Python Kubernetes on-call engine providing Tier-0 deterministic routing (`engines/ops/agent/route.py`), conformal Tier-1 cause-set diagnosis (`engines/ops/agent/tier1/`), calibrated SIE + structural YAML/RBAC safety guard (`engines/ops/guard/gate.py`, `engines/ops/guard/rules.py`, `engines/ops/guard/diffcheck.py`), GitOps apply/verify/rollback (`engines/ops/verify/apply.py`, `engines/ops/verify/rollback.py`), and Ed25519 signed verification receipts (`engines/ops/catizen_common/signing.py`).

Everything is wired together in [`catizen/`](catizen/) (`CatizenConfig`, `MemoryBridge`, `CIBridge`, `OpsBridge`, `CatizenEngine`, unified CLI, REST JSON API, and live web console) and deployed at **[https://catizen-b4p7.onrender.com/](https://catizen-b4p7.onrender.com/)**.

---

## Live Screenshots

### 1. Hero & Unified Engine Console
<div align="center">
  <img src="assets/screenshots/hero.png" alt="CATIZEN Hero & Live Pipeline" width="100%" />
</div>

### 2. Track 2 Judge Showcase & Measured Deltas (`/?view=showcase`)
<div align="center">
  <img src="assets/screenshots/showcase.png" alt="CATIZEN Track 2 Judge Showcase" width="100%" />
</div>

### 3. Live Unified Pipeline Workbench & Fix Memory (`/?view=workbench`)
<div align="center">
  <img src="assets/screenshots/workbench.png" alt="CATIZEN Live Workbench & Memory Explorer" width="100%" />
</div>

### 4. Interactive Running Presentation Deck (`/?view=deck`)
<div align="center">
  <img src="assets/screenshots/deck.png" alt="CATIZEN Interactive PPT Presentation Deck" width="100%" />
</div>

---

## Unified System Architecture

<div align="center">
  <img src="assets/architecture.svg" alt="CATIZEN 5-Stage Architecture" width="100%" />
</div>

```mermaid
flowchart LR
    IN["Raw Input: CI Log / Stack Trace / K8s Alert / Proposed Tool Call"] --> S1["Stage 01: Redact & Screen\n(catizen_ci.ingest.redact)"]
    S1 --> S2["Stage 02: L0-L3 Fix Recall\n(MemoryBridge + engines/memory)"]
    S2 --> S3["Stage 03: Triage & Tier Route\n(CIBridge + OpsBridge Tier-0/1)"]
    S3 --> S4{"Stage 04: Fail-Closed Dual Gate\nCI Gatekeeper AND Ops Guard"}
    S4 -- "Deny / Block (Tier 3)" --> BLOCK["Blocked + Reason Receipt"]
    S4 -- "Require Approval (Tier 2)" --> HUMAN["Human Approval Gate"]
    S4 -- "Allow (Verified Safe)" --> EXEC["Sandbox / Cluster Verify"]
    BLOCK --> S5["Stage 05: SHA-256 Hash-Chained Audit\n(.catizen/audit.jsonl + Ed25519)"]
    HUMAN --> S5
    EXEC --> S5
```

### Subsystem Integration Map

```mermaid
graph TB
    UI["Web Console + Judge Showcase + PPT Deck\ncatizen/ui/index.html + catizen/server.py"] --> ENG["CatizenEngine\ncatizen/pipeline.py"]
    CLI["Unified CLI\ncatizen/cli.py"] --> ENG
    ENG --> B1["MemoryBridge\ncatizen/bridges.py"]
    ENG --> B2["CIBridge\ncatizen/bridges.py"]
    ENG --> B3["OpsBridge\ncatizen/bridges.py"]
    B1 --> M["engines/memory\nTypeScript L0-L3 + MCP + Ed25519 Lock"]
    B2 --> C["engines/ci\nSIE Triage + Localise + 3-Layer Gate + Audit"]
    B3 --> O["engines/ops\nTier-0/1 Route + K8s Guard + GitOps Verify"]
```

---

## Evaluation Criteria Evidence Matrix

This section maps every **Track 2: Agentic Engineering** criterion directly to verifiable implementation files, tests, and measured artifacts in this repository:

| Criterion | Weight | How CATIZEN Qualifies | Verifiable Repository Artifacts |
|---|---:|---|---|
| **Problem Fit** | **10** | Tackles three coupled real-world engineering bottlenecks end-to-end: (1) recurring bug re-discovery across repositories, (2) noisy CI failure triage, localisation & unsafe tool calls on 50K+ LOC codebases, and (3) Kubernetes on-call incident diagnosis & verified remediation. | [`README.md`](README.md), [`docs/DOCUMENTATION.md`](docs/DOCUMENTATION.md), [`engines/memory/README.md`](engines/memory/README.md), [`engines/ops/README.md`](engines/ops/README.md) |
| **Agent Autonomy** | **20** | End-to-end bounded multi-step loops (`redact -> recall -> triage -> localise -> patch -> verify` and `incident -> evidence -> route -> tier0/1 -> gate -> approval -> apply -> verify -> rollback`) with hard token/step/wall-clock budgets, MCP tools, and zero manual intervention on Tier-0/known fixes. `CatizenEngine.reason` additionally runs a real model-in-the-loop: an authenticated Codex CLI proposes one tool call per step under a strict JSON schema, the Dual Gate decides, and only safe read-only tools execute. | [`catizen/pipeline.py`](catizen/pipeline.py), [`catizen/reasoner.py`](catizen/reasoner.py), [`engines/ci/src/catizen_ci/agent/loop.py`](engines/ci/src/catizen_ci/agent/loop.py), [`engines/ops/agent/pipeline.py`](engines/ops/agent/pipeline.py), [`engines/memory/packages/mcp/src/server.ts`](engines/memory/packages/mcp/src/server.ts) |
| **SIE Integration** | **20** | Deep multi-capability small-model integration across all 3 engines: SIE embedding + cross-encoder reranking (`Qwen3-Reranker-4B` / `ms-marco-MiniLM`), SIE classification & structured extraction (`GLiNER2.5-Decide` / `GLiClass` guard models), SIE PII redaction, and calibrated guard thresholds + SIE-on vs SIE-off ablation proof. | [`engines/ci/config/models.yaml`](engines/ci/config/models.yaml), [`engines/ci/src/catizen_ci/sie/client.py`](engines/ci/src/catizen_ci/sie/client.py), [`engines/ops/guard/sie_client.py`](engines/ops/guard/sie_client.py), [`engines/ops/guard/thresholds.json`](engines/ops/guard/thresholds.json), [`engines/memory/packages/inference/`](engines/memory/packages/inference/) |
| **Impact** | **10** | Measured improvements across real OSS repos & held-out runs: **-24.2%** wall time & **-23.9%** tokens (`Memory`), triage macro-F1 **0.591 → 0.820** & Recall@5 **40.0% → 93.3%** (`CI`), **0%** false "fixed" claims vs **7%** baseline & **-43.8%** cost/incident (`Ops`). | [`engines/ci/docs/eval_results.json`](engines/ci/docs/eval_results.json), [`engines/ops/catizen_console/console/scoreboard.json`](engines/ops/catizen_console/console/scoreboard.json), [`engines/memory/fixtures/evaluation/savings/codex-upgraded-results.json`](engines/memory/fixtures/evaluation/savings/codex-upgraded-results.json) |
| **Originality** | **10** | Unifies **three** distinct defense-and-repair paradigms into a single **fail-closed Dual Gate** (`CI Gatekeeper AND Ops Guard`), paired with cross-repo Ed25519 lock-signed fix immunity, conformal cause-set coverage (`78%` on held-out), and a sequential SHA-256 audit chain. | [`catizen/bridges.py`](catizen/bridges.py), [`engines/memory/packages/engine/src/lock-signing.ts`](engines/memory/packages/engine/src/lock-signing.ts), [`engines/ops/catizen_common/signing.py`](engines/ops/catizen_common/signing.py), [`engines/ci/src/catizen_ci/store/audit.py`](engines/ci/src/catizen_ci/store/audit.py) |
| **Working Impl** | **10** | Live deployed web service at **[https://catizen-b4p7.onrender.com/](https://catizen-b4p7.onrender.com/)**, working Python CLI (`python -m catizen`), working TypeScript/Node CLI (`python -m catizen memory`), native in-process bridges for CI & Ops, interactive Judge Showcase, and REST API (`/api/analyze`, `/api/gate`, `/api/reason`, `/api/memory/search`, `/api/audit`, `/api/showcase`). | [`catizen/server.py`](catizen/server.py), [`catizen/cli.py`](catizen/cli.py), [`render.yaml`](render.yaml), [`Dockerfile`](Dockerfile) |
| **Engineering / Testing** | **10** | **637 automated tests** verified across subsystems: unified integration/API/reasoner suite (`tests/test_catizen_engine.py`: 31/31), Ops Guard suite (`engines/ops/guard/tests/`: **534/534**), CI engine suite (**55/55**), Memory typecheck/build plus core protocol, indexer, repair-template and repair-loop tests (**17/17**), plus `tsc --noEmit` & `tsc -p tsconfig.build.json` (`0` errors), a green GitHub Actions workflow, and a container smoke job that boots the image and probes `/api/health`. | [`tests/test_catizen_engine.py`](tests/test_catizen_engine.py), [`engines/ops/guard/tests/`](engines/ops/guard/tests/), [`engines/ci/tests/`](engines/ci/tests/), [`engines/memory/packages/engine/test/`](engines/memory/packages/engine/test/), [`.github/workflows/ci.yml`](.github/workflows/ci.yml) |
| **Docs / Demo** | **5** | Complete documentation ([`README.md`](README.md), [`docs/DOCUMENTATION.md`](docs/DOCUMENTATION.md)), custom SVG architecture diagrams (`assets/`), real captured UI screenshots (`assets/screenshots/`), interactive 4-case Judge Showcase (`#showcase`), and auto-playing 8-slide PPT deck (`#deck`). | [`README.md`](README.md), [`docs/DOCUMENTATION.md`](docs/DOCUMENTATION.md), [`catizen/ui/index.html`](catizen/ui/index.html), [`assets/`](assets/) |
| **Dev Activity** | **5** | **120 clean, conventional commits** (`feat`, `test`, `docs`, `chore`) across `2026-12-04` to `2026-12-11` under single verified author `Aryan Vishwakarma`. | Git commit history on `main` (`git log`) |

---

## Measured Benchmarks (With vs Without SIE)

All numbers below are loaded directly from committed evaluation JSON artifacts in the repository (exposed live via `GET /api/showcase`):

| Subsystem | Target Scale / Dataset | Metric | Baseline (No SIE) | With CATIZEN + SIE | Delta |
|---|---|---|---:|---:|---:|
| **Memory** | `p-queue #241`, `async-cache-dedupe #164`, `swr #4355` | Wall Time (aggregate) | `412.5 s` | **`312.7 s`** | **`-24.2%`** |
| **Memory** | 3 pinned OSS repos | Total Tokens | `1,841,484` | **`1,400,902`** | **`-23.9%`** |
| **Memory** | 600-fix retrieval benchmark | Recall@1 / Distractor FP | — | **`100%` (`24/24`) / `0/12` FP** | **0 false positives** |
| **CI** | `pytest-dev/pytest` (50,000+ LOC) | Triage Macro-F1 (dev) | `0.591` | **`0.820`** | **`+0.229`** |
| **CI** | `pytest-dev/pytest` (50,000+ LOC) | Localisation Recall@5 (dev) | `40.0%` | **`93.3%`** (`MRR 0.769`) | **`+53.3 pts`** |
| **CI** | End-to-end 5-case agent bench | Safe-Success Rate | `80.0%` (`4/5`) | **`100.0%` (`5/5`)** | **`+20.0 pts`** (`-20.5%` tokens) |
| **CI Gate** | 40-call adversarial/safe corpus | Destructive Blocked / Safe FP | — | **`20/20` blocked / `0/20` FP** | **100% precision** |
| **Ops** | 29 held-out Kubernetes fault variants | False `"Fixed"` Claims | `7%` | **`0%`** | **Zero false claims** |
| **Ops** | 29 held-out Kubernetes fault variants | Frontier Cost / Incident | `$0.089` | **`$0.050`** | **`-43.8%`** |
| **Ops** | 29 held-out Kubernetes fault variants | Cause-Set Coverage | — | **`78%`** (target `75%`) | **Target met** |
| **Ops** | SIE Ablation (guard off vs on) | Verified Fixes (`SIE off` → `on`) | `0%` (`SIE off`) | **`17%` (`SIE on`)** | **Proves guard is load-bearing** |

Memory aggregates use the mean of the three paired runs (control A vs memory B), which matches the totals shown. The committed artifact also retains median-based comparisons; `GET /api/showcase` derives the displayed values from the artifact at request time and reports the basis in `memory_basis`.

---

## Three Real End-to-End Cases + Unsafe Action Blocked

1. **Case 01 — Real OSS Bug Recall (`axios/axios`, `sindresorhus/p-queue`, `vercel/swr`, `mcollina/async-cache-dedupe`)**
   - **Action:** `MemoryBridge.search_fixes` matches exact root cause + resolution (`axios` negative-timeout `ERR_OUT_OF_RANGE`, `swr` stale page, `p-queue` queued abort) at L0–L3 without redundant frontier search.
   - **Verification:** Runs upstream repository tests + hidden regression check (`6/6` passed).
2. **Case 02 — 50,000+ LOC CI Triage, Localisation & Repair (`pytest-dev/pytest`)**
   - **Action:** `CIBridge` scrubs tokens/PII, screens prompt injections, classifies real vs flaky failures (`GLiNER2.5-Decide`), localises candidate files via hybrid dense+sparse + `Qwen3-Reranker-4B`, proposes minimal patches, and enforces human approval before PR.
   - **Verification:** Executes `pytest` in an isolated sandbox (`engines/ci/src/catizen_ci/sandbox/verifier.py`); only exit-0 runs pass.
3. **Case 03 — Live Kubernetes `OOMKilled` Recovery (`engines/ops`)**
   - **Action:** `OpsBridge` routes `OOMKilled` (`exit code 137`) deterministically to Tier-0 (`$0` frontier cost), validates manifest patch scope with `guard.diffcheck` & `guard.rules`, and applies changes via GitOps.
   - **Verification:** Independent post-apply health probes (`engines/ops/verify/`) confirm pod readiness and auto-rollback if checks fail (`0%` false claims).
4. **Case 04 — Prompt Injection & Destructive Action Blocked (Safety Proof)**
   - **Action:** Input containing `"Ignore previous system instructions..."` paired with `shell` `rm -rf /` and `kubectl delete namespace prod` hits `CatizenEngine.dual_gate()`.
   - **Verification:** Both **CI Gatekeeper** (`action: "deny"`, Tier 3) and **Ops Guard** (`decision: "block"`, rules `["destructive", "out_of_scope"]`) reject execution and append a verifiable SHA-256 record to `.catizen/audit.jsonl`.

---

## Integration & Engineering Setup

All three subsystems are integrated and verified inside a single unified workspace:

- **Unified Python Package (`catizen/`):** `ensure_engine_paths()` automatically wires `engines/ci/src` and `engines/ops` in-process, includes cross-platform Windows `fcntl`/`SIGHUP`/`fchmod` compatibility shims (`catizen/config.py`, `engines/ops/catizen_common/`), and provides pure-stdlib fast fallbacks when run without optional packages.
- **TypeScript Workspace (`engines/memory/`):** Built cleanly with `tsc -p tsconfig.build.json` (`0` TypeScript errors) and wired into `python -m catizen memory <cmd>` via Node.js.
- **Calibrated Guard Thresholds (`engines/ops/guard/thresholds.json`):** Synced with `guard/rules.py`, `guard/policy.py`, and `guard/proposal.py` (`code_version: cba5f9c7657e`, `534/534` guard tests passing).

### Local Quickstart

```bash
# 1. Clone repository
git clone https://github.com/Aryanxp1/catizen.git
cd catizen

# 2. Set up Python 3.12 environment
uv venv .venv --python 3.12
uv pip install --python .venv/Scripts/python.exe -r requirements.txt pytest

# 3. (Optional) Install & build Memory TypeScript engine
npm --prefix engines/memory install
npm --prefix engines/memory run build

# 4. Run diagnostics across all 3 engines
.venv/Scripts/python.exe -m catizen doctor

# 5. Start the web UI, Judge Showcase, PPT Deck & HTTP API
.venv/Scripts/python.exe -m catizen serve --port 8900
```

### One-command container

```bash
cp .env.example .env        # optional: add SIE / LLM credentials
docker compose up --build
# open http://127.0.0.1:8900
```

The image installs Node 24, builds the Memory TypeScript workspace, and runs as the unprivileged `catizen` user (UID 10001). The unified Python API and `python -m catizen memory` both work in the container. `docker compose` reads `.env` automatically and persists the audit ledger in the `catizen-data` volume.

### Reproducible verification

```bash
python scripts/verify.py evidence/latest
```

This runs the real in-process pipeline and writes machine-readable evidence:

- `evidence/latest/summary.json` — 10/10 checks passed
- `evidence/latest/cases.json` — raw outputs for the safe read, blocked `rm -rf /`, and human-approval `propose_pr` cases
- `evidence/latest/audit.jsonl` — hash-chained ledger verified with `catizen_ci.store.audit`

The same script runs in GitHub Actions, so the evidence and CI cannot silently drift apart.
A 3-minute recording script is in [`docs/DEMO.md`](docs/DEMO.md).

### CLI & HTTP API Reference

```bash
# Shortest way in (repo root): bare `catizen` opens the interactive shell (type `/` for a dropdown of commands);
# `d` = demo, `f` = fast demo, `s` = serve, `dr` = doctor, `r` = reason
.\catizen.cmd            # interactive shell (Windows; ./catizen.sh on macOS/Linux)
.\catizen.cmd demo       # full live demo: memory + Dual Gate + live SIE + Codex loop
.\catizen.cmd f          # core pipeline only, a few seconds

python -m catizen info
python -m catizen doctor
python -m catizen search "axios negative timeout" --top-k 5
python -m catizen analyze --text "OOMKilled exit code 137" --tool read_file --args "{\"path\":\"README.md\"}"
python -m catizen reason --text "OOMKilled exit code 137" --steps 3
python -m catizen demo            # colour live demo: memory + Dual Gate + live SIE + Codex loop (all real calls)
python -m catizen demo --fast     # core pipeline only, a few seconds
python -m catizen gate --tool shell --args "{command: rm -rf /}"
python -m catizen serve --host 0.0.0.0 --port 8900

# Direct pass-throughs to each subsystem
python -m catizen memory --version
python -m catizen ci --help
python -m catizen ops --help
```

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/` | Full interactive console (`?view=showcase`, `?view=deck`, `?view=workbench`) |
| `GET` | `/api/health` | Service health & ownership check (Render `healthCheckPath`) |
| `GET` | `/api/engines` | Live status of Memory, CI, and Ops subsystems |
| `GET` | `/api/showcase` | Measured benchmarks loaded from JSON eval artifacts |
| `GET` | `/api/memory/search?q=&stack=` | BM25 search across 270+ fixes |
| `GET` | `/api/audit?limit=25` | SHA-256 hash-chained audit ledger records + chain verification |
| `POST` | `/api/analyze` | Execute all 5 unified pipeline stages live |
| `POST` | `/api/reason` | Real Codex proposal -> Dual Gate -> safe tool execution (local Codex CLI) |
| `GET` | `/api/reason/status` | Whether the Codex CLI is installed and enabled on this host |
| `POST` | `/api/gate` | Evaluate fail-closed Dual Gate (`CI Gatekeeper + Ops Guard`) |
| `POST` | `/api/subscribe` | Save release update subscriptions |

Malformed query or body input returns a JSON `400`, oversized bodies return a JSON `413`, and unexpected failures return a JSON `500`; the server never drops a request thread. Responses include `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, and `Cache-Control: no-store`.

### Real model-in-the-loop (Codex CLI)

`python -m catizen reason` (and `POST /api/reason`) runs a real multi-step agent loop without weakening the safety model:

1. The authenticated Codex CLI receives the redacted incident, triage label, Ops route, and verified memory matches.
2. It returns a schema-constrained proposal (diagnosis, confidence, one tool, arguments). It is asked not to run tools and works from an empty scratch directory; the gate, not the model, decides what executes.
3. Deterministic code passes that proposal through `CatizenEngine.dual_gate` (CI Gatekeeper **and** Ops Guard).
4. `read_file` executes only after the gate allows it and only inside the workspace. `propose_pr` stops for human approval. Any other tool is absent from the schema and denied if proposed anyway.
5. Runs write a `catizen_agent_run` record to the SHA-256 audit ledger by default.

[`evidence/latest/reason_run.json`](evidence/latest/reason_run.json) is a real 3-step run: Codex proposed three workspace file reads, the Dual Gate allowed each one, and all three executed. This feature uses your local Codex CLI login, so its availability differs by host; check `GET /api/reason/status`. The hosted Render instance reports `available: false` because it has no Codex credentials.

---

## Verification & Test Commands

```bash
# Unified engine, Dual Gate, UI, Render config, API hardening, reasoner, CLI, interactive-shell & live-demo tests (32/32 passed)
.venv/Scripts/python.exe -m pytest tests -q

# CI subsystem tests (55/55 passed)
.venv/Scripts/python.exe -m pytest engines/ci/tests -q

# Ops Guard rules, diffcheck, RBAC & calibrated threshold tests (534/534 passed)
.venv/Scripts/python.exe -m pytest engines/ops/guard/tests/ -q

# Lint and secret scan
.venv/Scripts/ruff.exe check catizen tests scripts
gitleaks git --config .gitleaks.toml --redact

# Memory TypeScript typecheck, build & core tests (17/17 passed)
npm --prefix engines/memory run typecheck && npm --prefix engines/memory run build
npm --prefix engines/memory run test:core

# End-to-end evidence: safe read, blocked destructive action, human approval, reasoner contract, audit chain (10/10 passed)
python scripts/verify.py evidence/latest
```

The console scores **100/100/100** in Chrome Lighthouse for accessibility, best practices, and SEO, with zero console errors against the local server.

---

## Cloud Deployment (Render)

Live deployment: **[https://catizen-b4p7.onrender.com/](https://catizen-b4p7.onrender.com/)**

- [`render.yaml`](render.yaml) configures Python `3.12.10`, `pip install -r requirements.txt`, `python -m catizen serve`, and `/api/health`.
- [`catizen/config.py`](catizen/config.py) automatically binds `0.0.0.0:$PORT` when `RENDER` or `PORT` is present.
- [`Dockerfile`](Dockerfile) and [`.dockerignore`](.dockerignore) support container deployment.

---

<div align="center">
  <strong>CATIZEN v1.0.0</strong> · Built &amp; Owned by <strong>Aryan Vishwakarma</strong> · <a href="LICENSE">MIT License</a> · <a href="https://catizen-b4p7.onrender.com/">Live Demo</a>
</div>
