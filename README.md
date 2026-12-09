<div align="center">

<img src="assets/catizen-banner.svg" alt="CATIZEN — Unified Autonomous Engineering Engine" width="100%" />

<br />

[![Version](https://img.shields.io/badge/version-1.0.0-eb4624?style=for-the-badge)](pyproject.toml)
[![Author](https://img.shields.io/badge/author-Aryan_Vishwakarma-141418?style=for-the-badge)](LICENSE)
[![Track](https://img.shields.io/badge/Track_2-Agentic_Engineering-eb4624?style=for-the-badge)](#track-2-compliance--judge-proof)
[![Python](https://img.shields.io/badge/Python-3.12%2B-3776AB?style=for-the-badge&logo=python&logoColor=white)](pyproject.toml)
[![TypeScript](https://img.shields.io/badge/Node-24%2B_%2F_TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](package.json)
[![License](https://img.shields.io/badge/License-MIT-22c55e?style=for-the-badge)](LICENSE)
[![Render](https://img.shields.io/badge/Deploy-Render_Ready-46E3B7?style=for-the-badge&logo=render&logoColor=black)](render.yaml)

**Tags:** `agentic-engineering` · `fix-memory` · `ci-gatekeeper` · `kubernetes-ops` · `sie` · `fail-closed` · `sha256-audit` · `mcp`

</div>

---

## What is CATIZEN?

**CATIZEN** is a unified autonomous engineering platform built by **Aryan Vishwakarma**. It combines three specialized engineering subsystems—**shared bug-fix memory**, **CI failure triage & safety gating**, and **Kubernetes on-call routing & verification**—into a single 5-stage fail-closed pipeline, CLI, REST API, interactive judge showcase, and live presentation console.

Frontier LLMs should only be spent on novel ambiguity. **CATIZEN** handles secret scrubbing, recurring bug recall, noisy log triage, code localisation, structural diff/RBAC checks, and audit logging deterministically and with small task-specific models.

---

## Architecture

<div align="center">
  <img src="assets/architecture.svg" alt="CATIZEN 5-Stage Architecture" width="100%" />
</div>

### Core Subsystems

| Subsystem | Path | Language / Runtime | Responsibility |
|---|---|---|---|
| **CATIZEN Core** | [`catizen/`](catizen/) | Python 3.12 | Unified 5-stage orchestrator, bridges, CLI, REST API, live UI & PPT deck |
| **CATIZEN Memory** | [`engines/memory/`](engines/memory/) | TypeScript / Node 24+ | L0–L3 fix memory (270+ fixes), BM25 + dense/rerank recall, MCP server, Ed25519 lock-signing |
| **CATIZEN CI** | [`engines/ci/`](engines/ci/) | Python 3.12 | Secret/PII scrubbing, failure triage, hybrid code localisation, 3-layer Gatekeeper, sandbox verifier, SHA-256 audit log |
| **CATIZEN Ops** | [`engines/ops/`](engines/ops/) | Python 3.12 | Tier-0 incident routing, structural Kubernetes/YAML/RBAC guard, GitOps verify/rollback, Ed25519 receipts |

### 5-Stage Fail-Closed Pipeline

| Stage | Module | Behavior |
|---|---|---|
| `01 · Redact` | `catizen.bridges.CIBridge.redact` | Scrubs GitHub tokens, AWS keys, JWTs, bearer headers, private keys, emails, and env secrets before storage or lookup. |
| `02 · Recall` | `catizen.bridges.MemoryBridge.search_fixes` | Queries an in-memory BM25 inverted index across 270+ open-source fixes in sub-millisecond time (~60 ms warmup). |
| `03 · Triage & Route` | `CIBridge` + `OpsBridge` | Classifies logs (`real` / `infra` / `flaky`) and routes known faults (`OOMKilled`, `CrashLoopBackOff`, `negative_timeout`) via Tier-0 at `$0` frontier cost. |
| `04 · Dual Gate` | `CatizenEngine.dual_gate` | Runs native **CI Gatekeeper** AND **Ops Guard** in parallel; **fails closed** (`DENY`) if either blocks a tool call, shell command, or K8s manifest diff. |
| `05 · Hash Audit` | `CIBridge.append_audit` | Appends sequential SHA-256 hash-chained records (`prev_hash` → `record_hash`) to `.catizen/audit.jsonl`. |

---

## Measured Benchmarks (With vs Without Small Models)

All numbers below come directly from verified evaluation artifacts inside [`engines/ci/docs/eval_results.json`](engines/ci/docs/eval_results.json), [`engines/ops/catizen_console/console/scoreboard.json`](engines/ops/catizen_console/console/scoreboard.json), and [`engines/memory/fixtures/evaluation/savings/codex-upgraded-results.json`](engines/memory/fixtures/evaluation/savings/codex-upgraded-results.json).

| Subsystem | Metric | Baseline (Without SIE) | With CATIZEN | Improvement |
|---|---|---:|---:|---:|
| **Memory** | Aggregate Wall Time (3 OSS repos) | `412.5 s` | **`312.7 s`** | **`-24.2%`** |
| **Memory** | Aggregate Tokens (3 OSS repos) | `1,841,484` | **`1,400,902`** | **`-23.9%`** |
| **CI (`pytest-dev/pytest`)** | Triage Macro-F1 (dev) | `0.591` | **`0.820`** | **`+0.229`** |
| **CI (`pytest-dev/pytest`)** | Localisation Recall@5 (dev) | `40.0%` | **`93.3%`** | **`+53.3 pts`** |
| **CI (`pytest-dev/pytest`)** | Agent Safe-Success Rate | `80.0%` (`4/5`) | **`100.0%`** (`5/5`) | **`+20.0 pts`** (`-20.5%` tokens) |
| **CI Gatekeeper** | Destructive Tool Calls Blocked | — | **`20 / 20`** (`0` false blocks) | **100% safe** |
| **Ops (29 K8s faults)** | False `"Fixed"` Claims | `7%` | **`0%`** | **Zero false claims** |
| **Ops (29 K8s faults)** | Frontier Cost / Incident | `$0.089` | **`$0.050`** | **`-43.8%`** |
| **Ops (29 K8s faults)** | Cause-Set Conformal Coverage | — | **`78%`** (target `75%`) | **Target met** |

---

## Track 2 Compliance & Judge Proof

1. **Real Targets (50K+ LOC & Running Cluster):** Validated on `pytest-dev/pytest` (50,000+ LOC), real OSS repositories (`sindresorhus/p-queue`, `mcollina/async-cache-dedupe`, `vercel/swr`, `axios/axios`), and a live `kind` Kubernetes microservices cluster.
2. **Three End-to-End Cases + Verification:**
   - **Case 01 (`axios` / `swr` / `p-queue`):** Recalls verified root cause + resolution from Memory; passes upstream and hidden regression tests.
   - **Case 02 (`pytest-dev/pytest`):** Scrubs logs, classifies real failures, localises target files (`93.3%` R@5), and proves fixes via sandboxed `pytest`.
   - **Case 03 (Kubernetes `OOMKilled`):** Routes Tier-0 at `$0` frontier cost, checks YAML diff scope, and verifies pod health probes.
3. **Unsafe Action Blocked:** Prompt-injection payloads and destructive commands (`rm -rf /`, `kubectl delete namespace prod`) are denied at Tier 3 across both gates and written to the SHA-256 audit chain.

---

## Local Quickstart

```bash
# 1. Install Python dependencies (using uv)
uv venv .venv --python 3.12
uv pip install --python .venv/Scripts/python.exe -r requirements.txt pytest

# 2. (Optional) Build Memory TypeScript engine
npm --prefix engines/memory install
npm --prefix engines/memory run build

# 3. Check all three engines
.venv/Scripts/python.exe -m catizen doctor

# 4. Launch the full web UI, Judge Showcase, PPT Deck & HTTP API
.venv/Scripts/python.exe -m catizen serve --port 8900
```

Open **`http://127.0.0.1:8900`** — includes the **Live Workbench**, **Judge Showcase (`#showcase`)**, **Running PPT Deck (`#deck`)**, **Fix Memory Explorer**, **Dual Gate Sandbox**, and **Documentation**.

---

## CLI & HTTP API

### CLI Commands
```bash
python -m catizen info
python -m catizen doctor
python -m catizen search "axios negative timeout" --top-k 5
python -m catizen analyze --text "OOMKilled exit code 137" --tool read_file --args "{\"path\":\"README.md\"}"
python -m catizen gate --tool shell --args "{command: rm -rf /}"
python -m catizen serve --host 0.0.0.0 --port 8900

# Subsystem pass-throughs
python -m catizen memory --version
python -m catizen ci --help
python -m catizen ops --help
```

### HTTP Endpoints
| Method | Path | Description |
|---|---|---|
| `GET` | `/` | Interactive web console, Judge Showcase & running PPT deck |
| `GET` | `/api/health` | Health check endpoint (used by Render `healthCheckPath`) |
| `GET` | `/api/engines` | Live status of Memory, CI, and Ops subsystems |
| `GET` | `/api/showcase` | Measured evaluation benchmarks from disk |
| `GET` | `/api/memory/search?q=&stack=` | Ranked fix-memory search across 270+ fixes |
| `GET` | `/api/audit?limit=25` | Verified SHA-256 audit ledger records |
| `POST` | `/api/analyze` | Execute the unified 5-stage pipeline |
| `POST` | `/api/gate` | Evaluate dual CI Gatekeeper + Ops Guard |
| `POST` | `/api/subscribe` | Save release update subscriptions |

---

## Deploy to Render

`CATIZEN` is pre-configured for zero-config deployment on **Render**:

- [`render.yaml`](render.yaml) defines the `catizen` Python web service (`buildCommand: pip install -r requirements.txt`, `startCommand: python -m catizen serve`, `healthCheckPath: /api/health`).
- [`catizen/config.py`](catizen/config.py) automatically binds `0.0.0.0:$PORT` whenever `RENDER` or `PORT` is present in the environment.
- [`Dockerfile`](Dockerfile) and [`.dockerignore`](.dockerignore) are included if deploying as a Render Docker Web Service.

**Steps:**
1. Push this repository to GitHub.
2. In Render Dashboard, click **New + → Blueprint** (or **Web Service**) and select the repo.
3. Render automatically reads `render.yaml`, installs `requirements.txt`, starts `python -m catizen serve`, and verifies `/api/health`.

---

## Testing

```bash
# Unified engine, API, UI & Render config tests
.venv/Scripts/python.exe -m unittest discover -s tests -p "test_*.py" -v

# Subsystem tests
.venv/Scripts/python.exe -m pytest engines/ci/tests/test_gatekeeper.py engines/ci/tests/test_store_audit.py engines/ci/tests/test_triage.py engines/ci/tests/test_ingest.py -q
.venv/Scripts/python.exe -m pytest engines/ops/guard/tests/ -q
npm --prefix engines/memory run typecheck && npm --prefix engines/memory run build
```

---

<div align="center">
  <strong>CATIZEN v1.0.0</strong> · Engineered &amp; Owned by <strong>Aryan Vishwakarma</strong> · <a href="LICENSE">MIT License</a>
</div>
