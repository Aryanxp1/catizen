"""CATIZEN — Unified Agentic Engineering Engine by Aryan Vishwakarma.

Combines three internal subsystems into one fast unified architecture:
  1. Memory Engine (engines/memory): L0-L3 shared bug-fix memory, applicability, and lock-signed regression immunity.
  2. CI Engine     (engines/ci):     Secret/PII redaction, CI failure triage, code localisation, 3-layer gatekeeper, sandbox verifier, hash-chained audit.
  3. Ops Engine    (engines/ops):    Tier-0/Tier-1 incident routing, Kubernetes/diff/RBAC policy guard, GitOps verify/rollback, Ed25519 signing, console.
"""

from __future__ import annotations

from catizen.config import OWNER, PROJECT_NAME, VERSION, CatizenConfig, ensure_engine_paths
from catizen.pipeline import CatizenEngine, PipelineResult

__all__ = [
    "OWNER",
    "PROJECT_NAME",
    "VERSION",
    "CatizenConfig",
    "CatizenEngine",
    "PipelineResult",
    "ensure_engine_paths",
]
