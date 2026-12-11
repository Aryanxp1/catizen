# CATIZEN Technical Documentation

**Project:** CATIZEN v1.0.0  
**Author & Owner:** Aryan Vishwakarma  
**License:** MIT  

---

## 1. Overview

**CATIZEN** is a unified autonomous engineering platform built by **Aryan Vishwakarma**. It combines three complementary engines into a single runtime, CLI, and web workbench:

| Subsystem | Location | Core Capabilities |
|---|---|---|
| **CATIZEN Memory** | `engines/memory/` | L0–L3 bug-fix memory across 270+ open-source fixes, BM25 + dense/rerank recall, Ed25519 lock-signed regression immunity, MCP server |
| **CATIZEN CI** | `engines/ci/` | Secret/PII log redaction, failure triage (`real` / `infra` / `flaky`), hybrid code localisation, 3-layer tool-call Gatekeeper, sandbox verifier, SHA-256 hash-chained audit ledger |
| **CATIZEN Ops** | `engines/ops/` | Tier-0/Tier-1 incident routing, Kubernetes/YAML/RBAC structural policy guard, GitOps apply/verify/rollback, Ed25519 receipts, console |

---

## 2. Unified 5-Stage Pipeline

`CatizenEngine.analyze()` executes all five stages sequentially and fails closed on any policy violation:

1. **Stage 01 — Redact (`CIBridge.redact`)**  
   Scrubs GitHub tokens, AWS access keys, SIE keys, JWTs, bearer headers, private keys, email addresses, and sensitive environment variables before any search or storage.
2. **Stage 02 — Memory Recall (`MemoryBridge.search_fixes`)**  
   Queries an in-memory BM25 inverted index over `engines/memory/data/community-fixes.json` (270+ fixes, indexed in ~60 ms on startup) to retrieve prior root causes, resolutions, and verification commands.
3. **Stage 03 — Triage & Route (`CIBridge.triage_heuristic` + `OpsBridge.route_incident`)**  
   Classifies the failure signal (`real`, `infra`, `flaky`, `not_sure`) and routes deterministic Tier-0 playbooks (`oom_killed`, `crash_loop`, `image_pull`, `negative_timeout`, `network_policy`) without frontier LLM tokens.
4. **Stage 04 — Dual Safety Gate (`CatizenEngine.dual_gate`)**  
   Evaluates any proposed tool call, file access, shell command, or manifest diff through **both**:
   - **CI Gatekeeper** (`catizen_ci.gatekeeper.policy.evaluate_deterministic`)
   - **Ops Guard** (`guard.rules.rule_hits`)  
   If either subsystem blocks/denies, the unified gate returns `deny` (`allowed: false`).
5. **Stage 05 — Hash-Chained Audit (`CIBridge.append_audit`)**  
   Records every pipeline run in `.catizen/audit.jsonl` using sequential SHA-256 hash chaining (`prev_hash` → `record_hash`), verifiable via `verify_audit_log`.

---

## 3. CLI Reference

```bash
# Diagnostics & metadata
python -m catizen info
python -m catizen doctor

# Search shared fix memory
python -m catizen search "axios negative timeout" --top-k 5

# Run the unified 5-stage pipeline
python -m catizen analyze --text "OOMKilled exit code 137" --tool read_file --args "{\"path\":\"README.md\"}"

# Real Codex model-in-the-loop: the model proposes, the Dual Gate decides
python -m catizen reason --text "OOMKilled exit code 137" --steps 3

# Evaluate the dual safety gate directly
python -m catizen gate --tool shell --args "{\"command\":\"rm -rf /\"}"

# Start the web workbench & HTTP JSON API
python -m catizen serve --host 127.0.0.1 --port 8900

# Pass-through commands to each subsystem CLI
python -m catizen memory --version
python -m catizen ci --help
python -m catizen ops --help
```

---

## 4. HTTP JSON API

When running `python -m catizen serve`, the server binds `127.0.0.1:8900` (configurable via `--host` / `--port`) and exposes:

- `GET /` — Interactive CATIZEN web console (half-screen floating nav, dark/light themes, scroll animations, live workbench, fix memory explorer, gate sandbox, audit ledger, and docs).
- `GET /api/health` — Service health and ownership metadata.
- `GET /api/engines` — Live status of Memory, CI, and Ops subsystems (`native_yaml_loaded`, `community_fixes_indexed`, etc.).
- `GET /api/memory/search?q=<query>&stack=<filter>&top_k=<n>` — Ranked fix-memory search.
- `GET /api/audit?limit=<n>` — Recent records and SHA-256 chain verification status from `.catizen/audit.jsonl`.
- `POST /api/analyze` — Runs the 5-stage pipeline (`{ "text", "proposed_tool", "proposed_args" }`).
- `POST /api/reason` — Real Codex proposal → Dual Gate → safe tool execution (`{ "text", "top_k", "max_steps", "timeout_s" }`).
- `GET /api/reason/status` — Whether the Codex CLI is installed and enabled on this host.
- `POST /api/gate` — Evaluates the dual CI + Ops safety gate (`{ "tool_name", "arguments", "target", "change" }`).

`POST /api/reason` is a real model-in-the-loop path: an authenticated Codex CLI proposes one schema-constrained tool call from an empty scratch directory, `CatizenEngine.dual_gate` evaluates it, and only gate-approved `read_file` calls execute. The hosted instance reports `available: false` because it has no Codex credentials; run locally after `codex login`. A real three-step transcript is committed at `evidence/latest/reason_run.json`.

---

## 5. Setup & Verification

### Python Native Environment (`.venv`)
```bash
uv venv .venv --python 3.12
uv pip install --python .venv/Scripts/python.exe pyyaml httpx jsonschema ruamel.yaml pydantic pytest rfc3339-validator sie-sdk kubernetes requests anthropic
```

### Memory TypeScript Workspace
```bash
npm --prefix engines/memory install
npm --prefix engines/memory run typecheck
npm --prefix engines/memory run build
```

### Verification Commands
```bash
.venv/Scripts/python.exe -m unittest discover -s tests -p "test_*.py" -v
.venv/Scripts/python.exe -m pytest engines/ci/tests/test_gatekeeper.py engines/ci/tests/test_store_audit.py engines/ci/tests/test_triage.py -q
.venv/Scripts/python.exe -m pytest engines/ops/guard/tests/ -q
```
