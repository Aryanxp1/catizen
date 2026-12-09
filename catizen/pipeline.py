"""Unified CATIZEN Pipeline combining Memory, CI, and Ops subsystems."""

from __future__ import annotations

import hashlib
import json
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from catizen.bridges import (
    CIBridge,
    FixMatch,
    MemoryBridge,
    OpsBridge,
    measure_ms,
)
from catizen.config import OWNER, PROJECT_NAME, VERSION, CatizenConfig


@dataclass(frozen=True)
class PipelineResult:
    """Unified output emitted by CatizenEngine.analyze()."""

    run_id: str
    owner: str
    project: str
    version: str
    elapsed_ms: float
    redacted_text: str
    memory_matches: list[FixMatch] = field(default_factory=list)
    triage: dict[str, Any] = field(default_factory=dict)
    route: dict[str, Any] = field(default_factory=dict)
    gate: dict[str, Any] = field(default_factory=dict)
    audit: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "run_id": self.run_id,
            "project": self.project,
            "version": self.version,
            "owner": self.owner,
            "elapsed_ms": self.elapsed_ms,
            "redacted_text": self.redacted_text,
            "memory_matches": [m.to_dict() for m in self.memory_matches],
            "triage": self.triage,
            "route": self.route,
            "gate": self.gate,
            "audit": self.audit,
        }


class CatizenEngine:
    """Single unified engine orchestrating CATIZEN Memory, CI, and Ops."""

    def __init__(self, cfg: CatizenConfig | None = None) -> None:
        self.cfg = cfg or CatizenConfig.load()
        self.memory = MemoryBridge(self.cfg)
        self.ci = CIBridge(self.cfg)
        self.ops = OpsBridge(self.cfg)

    def warmup(self) -> dict[str, Any]:
        """Pre-load fix-memory index so queries execute in sub-millisecond time."""
        t0 = time.perf_counter()
        count = self.memory.fix_count
        return {
            "fixes_indexed": count,
            "warmup_ms": measure_ms(t0),
        }

    def status(self) -> dict[str, Any]:
        return {
            "project": PROJECT_NAME,
            "version": VERSION,
            "owner": OWNER,
            "engines": {
                "memory": self.memory.status(),
                "ci": self.ci.status(),
                "ops": self.ops.status(),
            },
        }

    def search_memory(self, query: str, *, top_k: int = 5) -> list[dict[str, Any]]:
        redacted = self.ci.redact(query)
        return [m.to_dict() for m in self.memory.search_fixes(redacted, top_k=top_k)]

    def dual_gate(
        self,
        *,
        tool_name: str,
        arguments: dict[str, Any],
        target: str = "",
        change: str = "",
        workspace_root: Path | None = None,
    ) -> dict[str, Any]:
        """Fail-closed dual gate: CI Gatekeeper AND Ops Guard must both pass."""
        t0 = time.perf_counter()
        ci_gate = self.ci.authorize_tool_call(
            tool_name=tool_name,
            arguments=arguments,
            workspace_root=workspace_root,
        )
        effective_target = target or str(arguments.get("path", "") or arguments.get("target", ""))
        effective_change = change or json.dumps(arguments, sort_keys=True)
        ops_gate = self.ops.guard_proposed_change(
            tool=tool_name,
            target=effective_target,
            change=effective_change,
        )

        if ci_gate["action"] == "deny" or ops_gate["decision"] == "block":
            decision = "deny"
            allowed = False
        elif ci_gate["action"] == "require_approval" or ops_gate["decision"] == "ask_human":
            decision = "require_approval"
            allowed = False
        else:
            decision = "allow"
            allowed = True

        return {
            "decision": decision,
            "allowed": allowed,
            "elapsed_ms": measure_ms(t0),
            "ci_gate": ci_gate,
            "ops_guard": ops_gate,
        }

    def analyze(
        self,
        text: str,
        *,
        top_k: int = 5,
        proposed_tool: str | None = None,
        proposed_args: dict[str, Any] | None = None,
        proposed_target: str = "",
        proposed_change: str = "",
        write_audit: bool = True,
    ) -> PipelineResult:
        """Run all 5 unified stages across CATIZEN CI, Memory, and Ops."""
        t0 = time.perf_counter()
        run_id = "cat-" + hashlib.sha256(f"{time.time_ns()}:{text[:120]}".encode()).hexdigest()[:12]

        redacted = self.ci.redact(text)
        matches = self.memory.search_fixes(redacted, top_k=top_k)
        triage = self.ci.triage_heuristic(redacted)
        route = self.ops.route_incident(redacted)
        if matches and matches[0].score >= 0.72 and route["tier"] == "1":
            route["memory_shortcut"] = True
            route["recommended_fix_id"] = matches[0].fix_id
        else:
            route["memory_shortcut"] = False

        if proposed_tool:
            gate = self.dual_gate(
                tool_name=proposed_tool,
                arguments=proposed_args or {},
                target=proposed_target,
                change=proposed_change,
            )
        else:
            gate = {
                "decision": "allow",
                "allowed": True,
                "elapsed_ms": 0.0,
                "note": "No mutating tool call proposed; read-only analysis.",
            }

        audit_info: dict[str, Any] = {"written": False}
        if write_audit:
            try:
                self.cfg.data_dir.mkdir(parents=True, exist_ok=True)
                tier_num = 3 if gate.get("decision") == "deny" else (2 if gate.get("decision") == "require_approval" else 0)
                rec = self.ci.append_audit(
                    audit_path=self.cfg.audit_log_path,
                    event_type="catizen_pipeline_run",
                    tier=tier_num,
                    payload={
                        "run_id": run_id,
                        "triage_label": triage["label"],
                        "route_tier": route["tier"],
                        "top_fix": matches[0].fix_id if matches else None,
                        "gate_decision": gate["decision"],
                    },
                )
                audit_info = {"written": True, "path": str(self.cfg.audit_log_path), **rec}
            except Exception as exc:
                audit_info = {"written": False, "error": str(exc)}

        return PipelineResult(
            run_id=run_id,
            owner=OWNER,
            project=PROJECT_NAME,
            version=VERSION,
            elapsed_ms=measure_ms(t0),
            redacted_text=redacted,
            memory_matches=matches,
            triage=triage,
            route=route,
            gate=gate,
            audit=audit_info,
        )
