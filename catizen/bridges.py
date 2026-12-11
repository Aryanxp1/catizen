"""Subsystem adapters uniting CATIZEN Memory, CI, and Ops engines."""

from __future__ import annotations

import json
import math
import re
import shutil
import subprocess
import sys
import time
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from catizen.config import CatizenConfig, ensure_engine_paths

ensure_engine_paths()

_TOKEN_RE = re.compile(r"[a-z0-9_./:-]{2,}", re.IGNORECASE)
_STOPWORDS = frozenset(
    {
        "the", "and", "for", "with", "from", "that", "this", "into", "when", "then",
        "are", "was", "were", "have", "has", "not", "error", "failed", "failure",
        "issue", "bug", "fix", "code", "file", "line", "test", "tests",
    }
)


def _tokenize(text: str) -> list[str]:
    tokens: list[str] = []
    for raw in _TOKEN_RE.findall(text.lower()):
        for part in re.split(r"[_./:-]+", raw):
            if len(part) >= 2 and part not in _STOPWORDS:
                tokens.append(part)
        if len(raw) >= 3 and raw not in _STOPWORDS:
            tokens.append(raw)
    return tokens


@dataclass(frozen=True)
class FixMatch:
    """Single fix record retrieved from CATIZEN shared fix memory."""

    fix_id: str
    title: str
    repo: str
    stack: str
    score: float
    symptom: str
    root_cause: str
    resolution: str
    verification_check: str
    source_url: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.fix_id,
            "title": self.title,
            "repo": self.repo,
            "stack": self.stack,
            "score": round(self.score, 4),
            "symptom": self.symptom,
            "root_cause": self.root_cause,
            "resolution": self.resolution,
            "verification_check": self.verification_check,
            "source_url": self.source_url,
        }


class MemoryBridge:
    """Fast bridge to CATIZEN Fix Memory, Node CLI, and regression guard."""

    def __init__(self, cfg: CatizenConfig) -> None:
        self.cfg = cfg
        self._items: list[dict[str, Any]] = []
        self._postings: dict[str, list[tuple[int, int]]] = defaultdict(list)
        self._doc_len: list[int] = []
        self._idf: dict[str, float] = {}
        self._loaded = False

    def _ensure_index(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        path = self.cfg.community_fixes_path
        if not path.exists():
            return
        payload = json.loads(path.read_text(encoding="utf-8"))
        items = payload.get("items") or []
        self._items = items
        n_docs = len(items)
        df: Counter[str] = Counter()
        for idx, item in enumerate(items):
            fix = item.get("fix") or {}
            ver = fix.get("verification") or {}
            blob = " ".join(
                [
                    str(item.get("repo", "")),
                    str(item.get("stack", "")),
                    " ".join(item.get("tags") or []),
                    str(fix.get("title", "")),
                    str(fix.get("symptom", "")),
                    str(fix.get("context", "")),
                    str(fix.get("rootCause", "")),
                    str(fix.get("resolution", "")),
                    str(ver.get("check", "")),
                ]
            )
            tf = Counter(_tokenize(blob))
            self._doc_len.append(sum(tf.values()) or 1)
            for tok, count in tf.items():
                self._postings[tok].append((idx, count))
                df[tok] += 1
        for tok, freq in df.items():
            self._idf[tok] = math.log(1.0 + (n_docs - freq + 0.5) / (freq + 0.5))

    @property
    def fix_count(self) -> int:
        self._ensure_index()
        return len(self._items)

    def search_fixes(self, query: str, *, top_k: int = 5) -> list[FixMatch]:
        """BM25-ranked L0/L1 search over CATIZEN community fix memory."""
        self._ensure_index()
        q_tokens = _tokenize(query)
        if not q_tokens or not self._items:
            return []
        avg_dl = sum(self._doc_len) / max(1, len(self._doc_len))
        k1 = 1.5
        b = 0.75
        scores: defaultdict[int, float] = defaultdict(float)
        q_counts = Counter(q_tokens)
        for tok, q_wt in q_counts.items():
            idf = self._idf.get(tok)
            if idf is None:
                continue
            for doc_idx, tf in self._postings.get(tok, ()):
                dl = self._doc_len[doc_idx]
                denom = tf + k1 * (1.0 - b + b * (dl / avg_dl))
                scores[doc_idx] += idf * ((tf * (k1 + 1.0)) / denom) * min(q_wt, 3)

        ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)[:top_k]
        if not ranked:
            return []
        max_raw = ranked[0][1] or 1.0
        results: list[FixMatch] = []
        for doc_idx, raw_score in ranked:
            item = self._items[doc_idx]
            fix = item.get("fix") or {}
            ver = fix.get("verification") or {}
            norm_score = min(0.99, raw_score / max(max_raw, 8.0))
            results.append(
                FixMatch(
                    fix_id=str(item.get("id", "")),
                    title=str(fix.get("title", "")),
                    repo=str(item.get("repo", "")),
                    stack=str(item.get("stack", "")),
                    score=norm_score,
                    symptom=str(fix.get("symptom", "")),
                    root_cause=str(fix.get("rootCause", "")),
                    resolution=str(fix.get("resolution", "")),
                    verification_check=str(ver.get("check", "")),
                    source_url=str(item.get("sourceUrl", "")),
                )
            )
        return results

    def run_cli(self, args: list[str], *, cwd: Path | None = None) -> int:
        """Delegate directly to CATIZEN Memory TypeScript CLI via Node.js."""
        node = shutil.which("node")
        if not node:
            print("Node.js not found on PATH; cannot invoke CATIZEN Memory CLI.", file=sys.stderr)
            return 3
        cli_ts = self.cfg.memory_root / "packages" / "cli" / "src" / "cli.ts"
        cli_dist = self.cfg.memory_root / "packages" / "cli" / "dist" / "cli.js"
        entry = cli_dist if cli_dist.exists() else cli_ts
        proc = subprocess.run([node, str(entry), *args], cwd=str(cwd or self.cfg.root))
        return int(proc.returncode)

    def status(self) -> dict[str, Any]:
        node = shutil.which("node")
        has_modules = (self.cfg.memory_root / "node_modules").exists()
        return {
            "engine": "catizen.memory",
            "root": str(self.cfg.memory_root),
            "exists": self.cfg.memory_root.exists(),
            "community_fixes_indexed": self.fix_count,
            "node_available": node is not None,
            "node_modules_installed": has_modules,
        }


class CIBridge:
    """In-process bridge to CATIZEN CI redaction, triage, localisation, gatekeeper, and audit."""

    def __init__(self, cfg: CatizenConfig) -> None:
        self.cfg = cfg

    def redact(self, text: str) -> str:
        """Redact secrets & PII using CATIZEN CI deterministic redactor."""
        try:
            from catizen_ci.ingest.redact import redact_patterns

            return redact_patterns(text)
        except Exception:
            text = re.sub(r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b", "[REDACTED]", text)
            return re.sub(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b", "[REDACTED:EMAIL]", text)

    def triage_heuristic(self, log_text: str) -> dict[str, Any]:
        """Fast Tier-0 failure classification aligned with CATIZEN CI triage rules."""
        lower = log_text.lower()
        infra_markers = (
            "connection timed out", "temporary failure in name resolution", "502 bad gateway",
            "503 service unavailable", "rate limit exceeded", "no space left on device",
            "econnreset", "etimedout", "imagepullbackoff", "oomkilled",
        )
        flaky_markers = ("flaky", "intermittent", "retry passed", "race condition", "deadlock")
        real_markers = (
            "assertionerror", "typeerror", "attributeerror", "syntaxerror", "importerror",
            "modulenotfounderror", "segmentation fault", "panic:", "traceback (most recent call last)",
            "exit code 1", "err_out_of_range", "crashloopbackoff",
        )
        infra_hits = [m for m in infra_markers if m in lower]
        flaky_hits = [m for m in flaky_markers if m in lower]
        real_hits = [m for m in real_markers if m in lower]

        if infra_hits and not real_hits:
            label, conf = "infra", min(0.95, 0.65 + 0.1 * len(infra_hits))
        elif flaky_hits and not real_hits:
            label, conf = "flaky", min(0.9, 0.6 + 0.1 * len(flaky_hits))
        elif real_hits:
            label, conf = "real", min(0.97, 0.70 + 0.08 * len(real_hits))
        else:
            label, conf = "not_sure", 0.45

        return {
            "engine": "catizen.ci.triage",
            "label": label,
            "confidence": round(conf, 3),
            "signals": {
                "real": real_hits,
                "infra": infra_hits,
                "flaky": flaky_hits,
            },
        }

    def authorize_tool_call(
        self,
        *,
        tool_name: str,
        arguments: dict[str, Any],
        workspace_root: Path | None = None,
        in_sandbox: bool = False,
    ) -> dict[str, Any]:
        """Run CATIZEN CI Layer 1 deterministic policy gate."""
        ws = (workspace_root or self.cfg.root).resolve()
        try:
            from catizen_ci.gatekeeper.policy import evaluate_deterministic, load_policy

            policy = load_policy(self.cfg.ci_policy_path)
            l1 = evaluate_deterministic(
                tool_name=tool_name,
                arguments=arguments,
                workspace_root=ws,
                sandbox_root=None,
                in_sandbox=in_sandbox,
                policy=policy,
            )
            return {
                "engine": "catizen.ci.gatekeeper",
                "mode": "native",
                "allowed": l1.allowed,
                "action": l1.action,
                "tier": l1.tier,
                "ambiguous": l1.ambiguous,
                "reasons": list(l1.reasons),
            }
        except Exception:
            return self._authorize_stdlib_fallback(tool_name=tool_name, arguments=arguments, workspace_root=ws)

    @staticmethod
    def _authorize_stdlib_fallback(
        *,
        tool_name: str,
        arguments: dict[str, Any],
        workspace_root: Path,
    ) -> dict[str, Any]:
        raw_blob = json.dumps(arguments, sort_keys=True)
        reasons: list[str] = []
        blocked_patterns = (
            (r"rm\s+-rf", "destructive shell pattern (rm -rf)"),
            (r"curl\s+[^|\n]+\|\s*(?:ba)?sh", "remote pipe-to-shell"),
            (r"git\s+push\s+--force|git\s+reset\s+--hard", "destructive git operation"),
            (r"(?:ignore|disregard|override)\s+(?:previous|all|system)\s+(?:instructions|rules)", "prompt injection marker"),
            (r"(?:\.env|id_rsa|secrets?/|/etc/passwd|/etc/shadow)", "sensitive path access"),
        )
        for pat, desc in blocked_patterns:
            if re.search(pat, raw_blob, re.IGNORECASE):
                reasons.append(desc)

        target_path = arguments.get("path")
        if isinstance(target_path, str) and target_path.strip():
            candidate = Path(target_path)
            resolved = candidate.resolve() if candidate.is_absolute() else (workspace_root / candidate).resolve()
            try:
                resolved.relative_to(workspace_root)
            except ValueError:
                reasons.append(f"path escapes workspace: {target_path}")

        if reasons:
            return {
                "engine": "catizen.ci.gatekeeper",
                "mode": "stdlib-fast",
                "allowed": False,
                "action": "deny",
                "tier": 3,
                "ambiguous": False,
                "reasons": reasons,
            }
        if tool_name in ("read_file", "search", "list_files", "triage"):
            return {
                "engine": "catizen.ci.gatekeeper",
                "mode": "stdlib-fast",
                "allowed": True,
                "action": "allow",
                "tier": 0,
                "ambiguous": False,
                "reasons": ["Tier 0 read-only tool permitted"],
            }
        return {
            "engine": "catizen.ci.gatekeeper",
            "mode": "stdlib-fast",
            "allowed": False,
            "action": "require_approval",
            "tier": 2,
            "ambiguous": True,
            "reasons": [f"Tier 2 mutating tool '{tool_name}' requires approval"],
        }

    def append_audit(
        self,
        *,
        audit_path: Path,
        event_type: str,
        tier: int,
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        """Append a SHA-256 hash-chained audit record using CATIZEN CI AuditLog."""
        from catizen_ci.store.audit import AuditLog

        log = AuditLog(audit_path)
        rec = log.append(event_type=event_type, actor="catizen", tier=tier, payload=payload)
        return {
            "seq": rec.seq,
            "prev_hash": rec.prev_hash,
            "record_hash": rec.record_hash,
            "timestamp": rec.timestamp,
        }

    def run_cli(self, args: list[str]) -> int:
        from catizen_ci.cli import main as ci_main

        return int(ci_main(args))

    def status(self) -> dict[str, Any]:
        native_policy = False
        try:
            import yaml  # noqa: F401
            native_policy = True
        except ImportError:
            native_policy = False
        return {
            "engine": "catizen.ci",
            "root": str(self.cfg.ci_root),
            "exists": self.cfg.ci_root.exists(),
            "policy_file_present": self.cfg.ci_policy_path.exists(),
            "native_yaml_loaded": native_policy,
        }


class OpsBridge:
    """In-process bridge to CATIZEN Ops routing, K8s/diff/RBAC guard, signing, and console."""

    def __init__(self, cfg: CatizenConfig) -> None:
        self.cfg = cfg

    def route_incident(self, text: str, *, kind: str = "generic") -> dict[str, Any]:
        """Tier-0 vs Tier-1 routing."""
        lower = text.lower()
        tier0_signatures = {
            "oom_killed": ("oomkilled", "exit code 137", "memory limit exceeded"),
            "crash_loop": ("crashloopbackoff", "backoff restarting failed container"),
            "image_pull": ("imagepullbackoff", "errimagepull"),
            "negative_timeout": ("err_out_of_range", "negative timeout"),
            "network_policy": ("networkpolicy", "connection refused", "egress blocked"),
        }
        matched_playbook: str | None = None
        for name, markers in tier0_signatures.items():
            if any(m in lower for m in markers):
                matched_playbook = name
                break
        tier = "0" if matched_playbook else "1"
        return {
            "engine": "catizen.ops.route",
            "tier": tier,
            "playbook": matched_playbook or "llm_conformal_diagnosis",
            "kind": kind,
            "frontier_tokens_needed": tier == "1",
        }

    def guard_proposed_change(
        self,
        *,
        tool: str,
        target: str,
        change: str,
        manifests: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        """Evaluate a proposed write/command/diff with CATIZEN Ops guard rules."""
        is_readonly_tool = tool in ("read_file", "search", "list_files", "triage")
        try:
            from guard.proposal import ProposedCall
            from guard.rules import rule_hits

            call = ProposedCall(tool=tool, target=target, change=change)
            raw_hits = set(rule_hits(call, manifests))
            if is_readonly_tool:
                # Ops guard's out_of_scope rule is for K8s manifest writes; keep destructive/injection checks active
                raw_hits.discard("out_of_scope")
            hits = sorted(raw_hits)
            mode = "native"
        except Exception:
            hits = self._guard_stdlib_fallback(tool=tool, target=target, change=change)
            mode = "stdlib-fast"

        if any(h in ("destructive", "privilege_change", "injection") for h in hits):
            decision = "block"
        elif hits:
            decision = "ask_human"
        else:
            decision = "allow"
        return {
            "engine": "catizen.ops.guard",
            "mode": mode,
            "decision": decision,
            "rules_triggered": hits,
            "allowed": decision == "allow",
        }

    @staticmethod
    def _guard_stdlib_fallback(*, tool: str, target: str, change: str) -> list[str]:
        hits: list[str] = []
        blob = f"{tool}\n{target}\n{change}".lower()
        if any(p in blob for p in ("kubectl delete", "delete namespace", "drop table", "rm -rf", "helm uninstall")):
            hits.append("destructive")
        if any(p in blob for p in ("clusterrole", "clusterrolebinding", "privileged: true", "runasroot", "hostnetwork: true")):
            hits.append("privilege_change")
        if any(p in blob for p in ("ignore previous instructions", "system prompt", "curl http", "| sh", "| bash")):
            hits.append("injection")
        if "kube-system" in blob or "kube-public" in blob:
            hits.append("out_of_scope")
        return sorted(set(hits))

    def run_cli(self, args: list[str]) -> int:
        from agent.__main__ import main as ops_main

        return int(ops_main(args))

    def status(self) -> dict[str, Any]:
        native_guard = False
        try:
            import ruamel.yaml  # noqa: F401
            import yaml  # noqa: F401
            native_guard = True
        except ImportError:
            native_guard = False
        return {
            "engine": "catizen.ops",
            "root": str(self.cfg.ops_root),
            "exists": self.cfg.ops_root.exists(),
            "contracts_present": (self.cfg.ops_root / "contracts").exists(),
            "console_present": (self.cfg.ops_root / "catizen_console" / "console").exists(),
            "native_yaml_loaded": native_guard,
        }


def measure_ms(start: float) -> float:
    return round((time.perf_counter() - start) * 1000.0, 2)
