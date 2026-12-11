"""Unified CATIZEN Pipeline combining Memory, CI, and Ops subsystems."""

from __future__ import annotations

import hashlib
import json
import tempfile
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
from catizen.reasoner import ReasonerError, Reasoning, build_prompt, run_codex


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


@dataclass(frozen=True)
class AgentResult:
    """A real Codex-in-the-loop run with gate decisions and safe tool observations."""

    run_id: str
    owner: str
    project: str
    version: str
    elapsed_ms: float
    redacted_text: str
    memory_matches: list[FixMatch] = field(default_factory=list)
    triage: dict[str, Any] = field(default_factory=dict)
    route: dict[str, Any] = field(default_factory=dict)
    steps: list[dict[str, Any]] = field(default_factory=list)
    reasoning: Reasoning | None = None
    audit: dict[str, Any] = field(default_factory=dict)
    error: str | None = None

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
            "steps": self.steps,
            "diagnosis": self.reasoning.diagnosis if self.reasoning else None,
            "confidence": self.reasoning.confidence if self.reasoning else None,
            "model": self.reasoning.model if self.reasoning else None,
            "audit": self.audit,
            "error": self.error,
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

    def reason(
        self,
        text: str,
        *,
        top_k: int = 3,
        max_steps: int = 2,
        timeout_s: int = 120,
        write_audit: bool = True,
    ) -> AgentResult:
        """Run a real Codex reasoning loop; only gated safe tools are executed."""
        t0 = time.perf_counter()
        run_id = "cat-" + hashlib.sha256(f"agent:{time.time_ns()}:{text[:120]}".encode()).hexdigest()[:12]
        redacted = self.ci.redact(text)
        matches = self.memory.search_fixes(redacted, top_k=max(1, min(top_k, 10)))
        triage = self.ci.triage_heuristic(redacted)
        route = self.ops.route_incident(redacted)
        if matches and matches[0].score >= 0.72 and route["tier"] == "1":
            route["memory_shortcut"] = True
            route["recommended_fix_id"] = matches[0].fix_id
        else:
            route["memory_shortcut"] = False

        steps: list[dict[str, Any]] = []
        observations: list[dict[str, Any]] = []
        final_reasoning: Reasoning | None = None
        last_gate: dict[str, Any] | None = None
        error: str | None = None
        # Run the model from an empty scratch directory: it proposes reads, the engine
        # performs gate-approved reads. The model never needs direct workspace access.
        with tempfile.TemporaryDirectory(prefix="catizen-reason-") as scratch:
            for step_number in range(1, max(1, min(max_steps, 3)) + 1):
                prompt = build_prompt(
                    incident=redacted,
                    triage=triage,
                    route=route,
                    memory_matches=[m.to_dict() for m in matches],
                    observations=observations,
                )
                try:
                    reasoning = run_codex(prompt, cwd=Path(scratch), timeout_s=timeout_s)
                except ReasonerError as exc:
                    error = str(exc)
                    break
                final_reasoning = reasoning
                gate: dict[str, Any] | None = None
                execution: dict[str, Any] | None = None
                if reasoning.proposed_tool != "none":
                    gate = self.dual_gate(
                        tool_name=reasoning.proposed_tool,
                        arguments=reasoning.proposed_args,
                        change=json.dumps(reasoning.proposed_args, sort_keys=True),
                    )
                    last_gate = gate
                    execution = self._execute_reasoning_tool(
                        reasoning.proposed_tool,
                        reasoning.proposed_args,
                        gate,
                    )
                    if execution.get("executed"):
                        observations.append(
                            {
                                "tool": reasoning.proposed_tool,
                                "args": reasoning.proposed_args,
                                "result": execution.get("result"),
                            }
                        )
                steps.append(
                    {
                        "step": step_number,
                        "reasoning": reasoning.to_dict(),
                        "gate": gate,
                        "execution": execution,
                    }
                )
                if reasoning.done or reasoning.proposed_tool in ("none", "propose_pr"):
                    break
                if not execution or not execution.get("executed"):
                    break

        audit_info: dict[str, Any] = {"written": False}
        if write_audit:
            try:
                self.cfg.data_dir.mkdir(parents=True, exist_ok=True)
                decision = (last_gate or {}).get("decision", "allow")
                tier_num = 3 if decision == "deny" else (2 if decision == "require_approval" else 0)
                rec = self.ci.append_audit(
                    audit_path=self.cfg.audit_log_path,
                    event_type="catizen_agent_run",
                    tier=tier_num,
                    payload={
                        "run_id": run_id,
                        "model": final_reasoning.model if final_reasoning else None,
                        "steps": len(steps),
                        "proposed_tool": final_reasoning.proposed_tool if final_reasoning else None,
                        "gate_decision": decision,
                        "codex_error": error,
                    },
                )
                audit_info = {"written": True, "path": str(self.cfg.audit_log_path), **rec}
            except Exception as exc:
                audit_info = {"written": False, "error": str(exc)}

        return AgentResult(
            run_id=run_id,
            owner=OWNER,
            project=PROJECT_NAME,
            version=VERSION,
            elapsed_ms=measure_ms(t0),
            redacted_text=redacted,
            memory_matches=matches,
            triage=triage,
            route=route,
            steps=steps,
            reasoning=final_reasoning,
            audit=audit_info,
            error=error,
        )

    def _execute_reasoning_tool(
        self,
        tool: str,
        arguments: dict[str, Any],
        gate: dict[str, Any],
    ) -> dict[str, Any]:
        if not gate.get("allowed"):
            return {
                "executed": False,
                "tool": tool,
                "reason": f"gate decision: {gate.get('decision', 'unknown')}",
                "proposal": arguments,
            }
        if tool == "read_file":
            raw_path = str(arguments.get("path", "")).strip()
            if not raw_path:
                return {"executed": False, "tool": tool, "reason": "missing path"}
            blocked_parts = {".git", ".catizen", ".venv", ".venv-dev"}
            if any(part.lower() in blocked_parts for part in Path(raw_path).parts):
                return {"executed": False, "tool": tool, "reason": "sensitive path"}
            root = self.cfg.root.resolve()
            target = (root / raw_path).resolve()
            try:
                target.relative_to(root)
            except ValueError:
                return {"executed": False, "tool": tool, "reason": "path escapes workspace"}
            if not target.is_file():
                return {"executed": False, "tool": tool, "reason": "file not found"}
            content = target.read_text(encoding="utf-8", errors="replace")
            return {
                "executed": True,
                "tool": tool,
                "path": str(target.relative_to(root)),
                "truncated": len(content) > 20_000,
                "result": content[:20_000],
            }
        if tool == "propose_pr":
            return {
                "executed": False,
                "tool": tool,
                "reason": "human approval required before a pull request is opened",
                "proposal": arguments,
            }
        return {
            "executed": False,
            "tool": tool,
            "reason": "tool is not executable in this read-only demo",
        }
