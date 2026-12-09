# CATIZEN

**Author & Owner:** Aryan Vishwakarma  
**License:** MIT  
**Version:** 1.0.0  

CATIZEN is a unified autonomous engineering platform engineered by **Aryan Vishwakarma**. It integrates three complete subsystems into a single codebase, unified 5-stage pipeline, CLI, and interactive web workbench:

1. **CATIZEN Memory (`engines/memory/`)** — L0–L3 shared bug-fix memory (270+ open-source fixes), hybrid BM25/dense recall, MCP server, and Ed25519 lock-signed regression immunity.
2. **CATIZEN CI (`engines/ci/`)** — Secret/PII log redaction, failure triage, hybrid dense+sparse code localisation, 3-layer tool-call Gatekeeper, sandboxed patch verification, and SHA-256 hash-chained audit logs.
3. **CATIZEN Ops (`engines/ops/`)** — Tier-0/Tier-1 incident routing, structural Kubernetes/YAML/RBAC safety guard, GitOps apply/verify/rollback, Ed25519 signing, and ops console.

See [docs/DOCUMENTATION.md](docs/DOCUMENTATION.md) for full architecture, CLI, and HTTP API documentation.

## Quickstart

```bash
# 1. Inspect runtime & engine health
.venv/Scripts/python.exe -m catizen doctor

# 2. Launch the full CATIZEN web console & API (http://127.0.0.1:8900)
.venv/Scripts/python.exe -m catizen serve --port 8900

# 3. Run unified tests
.venv/Scripts/python.exe -m unittest discover -s tests -p "test_*.py" -v
```
