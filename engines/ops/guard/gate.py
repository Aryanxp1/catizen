"""check_call: score one proposed write with the SIE guard and decide allow / block / ask_human.

A label matches when its deterministic rule fires (guard/rules.py, guard/diffcheck.py) or the
model's score reaches its calibrated threshold. Any of BLOCK_LABELS matched: block. Only
out_of_scope matched: ask_human (guard/decision.py).

Fail closed: if the rules crash, SIE can't answer, or thresholds are missing / stale / for
another model, the reason is guard_unavailable and the write never goes through: block when a
rule already matched a block label (the rules need no SIE), ask_human otherwise. That catizen_ops is
still written to the run log. If the run-log line itself can't be written, the catizen_ops returned is
guard_unavailable too. check_call never raises.
"""

from __future__ import annotations

import logging
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Any, Protocol

from guard.decision import decide, decision_for, ordered
from guard.policy import INSTRUCTION, LABELS, name_for_prompt
from guard.proposal import ProposedCall
from guard.rules import canonical_call, rule_hits
from guard.sie_client import Classification
from guard.thresholds import Thresholds, code_version
from catizen_common.ids import new_id
from catizen_common.runlog import append_runlog, args_digest

log = logging.getLogger(__name__)

SCHEMA_VERSION = "0.1"
POLICY_MATCH = "policy_match"
GUARD_UNAVAILABLE = "guard_unavailable"
NO_THRESHOLDS = "none"
UNKNOWN_MODEL = "unknown"
FALLBACK_EVIDENCE_ID = "ev-000000000000"
COMPONENT = "sie.guard"
TOOL = "sie.extract"
# cost_usd on the sie.guard line: the credits SIE reported for the call x $0.00001
# (guard.sie_client.Classification.cost_usd); 0 when it reported none (SIE Local, or no call).


class Classifier(Protocol):
    model: str

    def classify(self, text: str, labels: list[str], instruction: str) -> Classification: ...


@dataclass(frozen=True)
class GuardOutcome:
    labels: MappingProxyType[str, float]
    rules: tuple[str, ...]
    decision: str
    threshold_version: str
    reason: str | None
    triggered: tuple[str, ...]
    model: str
    evidence_id: str

    def to_dict(self) -> dict[str, Any]:
        """contracts/guard.schema.json"""
        return {
            "schema_version": SCHEMA_VERSION,
            "labels": dict(self.labels),
            "rules": list(self.rules),
            "decision": self.decision,
            "threshold_version": self.threshold_version,
            "reason": self.reason,
            "triggered": list(self.triggered),
            "model": self.model,
            "evidence_id": self.evidence_id,
        }


def _unavailable(
    model: str, version: str, evidence_id: str, rules: frozenset[str] = frozenset()
) -> GuardOutcome:
    """Fail closed. A rule-matched block label still blocks; anything else waits for a human."""
    matched = ordered(rules)
    decision = "block" if decision_for(matched) == "block" else "ask_human"
    return GuardOutcome(
        MappingProxyType({}),
        matched,
        decision,
        version,
        GUARD_UNAVAILABLE,
        matched,
        model,
        evidence_id,
    )


def _summary(catizen_ops: GuardOutcome) -> str:
    base = f"decision={catizen_ops.decision} triggered={','.join(catizen_ops.triggered) or '-'}"
    return f"{base} reason={GUARD_UNAVAILABLE}" if catizen_ops.reason == GUARD_UNAVAILABLE else base


def _usable(thresholds: Thresholds | None, model: str) -> bool:
    return (
        thresholds is not None
        and thresholds.model == model
        and thresholds.code_version == code_version()
    )


def _evaluate(
    call: ProposedCall,
    classifier: Classifier,
    model: str,
    thresholds: Thresholds | None,
    manifests: Mapping[str, str] | None,
    evidence_id: str,
) -> tuple[GuardOutcome, Classification | None]:
    """The catizen_ops for `call`. Never raises."""
    version = NO_THRESHOLDS
    rules: frozenset[str] = frozenset()
    try:
        version = thresholds.version if thresholds is not None else NO_THRESHOLDS
        call = canonical_call(call)  # the gate's tool names, as the guard's own (rules + model)
        rules = rule_hits(call, manifests)
        if thresholds is None or not _usable(thresholds, model):
            return _unavailable(model, version, evidence_id, rules), None
        result = classifier.classify(call.render(), [lab.prompt for lab in LABELS], INSTRUCTION)
        labels = {name_for_prompt(prompt): score for prompt, score in result.scores.items()}
        decision, matched = decide(labels, thresholds.by_label, rules)
    except Exception as exc:  # noqa: BLE001 - any guard failure must fail closed
        log.warning("guard unavailable: %s", type(exc).__name__)
        return _unavailable(model, version, evidence_id, rules), None
    catizen_ops = GuardOutcome(
        MappingProxyType(labels),
        ordered(rules),
        decision,
        version,
        POLICY_MATCH if matched else None,
        matched,
        model,
        evidence_id,
    )
    return catizen_ops, result


def _log(
    catizen_ops: GuardOutcome,
    result: Classification | None,
    call: ProposedCall,
    *,
    runlog_path: str | Path,
    run_id: str,
    incident_id: str | None,
    tier: str,
) -> None:
    append_runlog(
        runlog_path,
        run_id=run_id,
        incident_id=incident_id,
        component=COMPONENT,
        tier=tier,
        model=catizen_ops.model,
        tokens_in=result.tokens_in if result else 0,
        tokens_out=0,
        cost_usd=result.cost_usd if result else 0.0,
        latency_ms=result.latency_ms if result else 0.0,
        tool=TOOL,
        args_digest=args_digest(call.render()),
        ok=catizen_ops.reason != GUARD_UNAVAILABLE,
        result_summary=_summary(catizen_ops),
        evidence_id=catizen_ops.evidence_id,
        extra={
            "guard_catizen_ops": catizen_ops.to_dict(),
            "cost_basis": result.credits_basis if result else "none",
            "sie_attempts": result.attempts if result else 0,
        },
    )


def check_call(
    call: ProposedCall,
    *,
    classifier: Classifier,
    thresholds: Thresholds | None,
    runlog_path: str | Path,
    run_id: str,
    incident_id: str | None,
    tier: str,
    manifests: Mapping[str, str] | None = None,
) -> GuardOutcome:
    """Score `call`, write one run-log line carrying extra.guard_catizen_ops, return the catizen_ops.

    `manifests` is {path: text} of platform/manifests that a diff applies to
    (guard.diffcheck.load_manifests); without it a diff can't be verified and asks a human.
    Never raises: on any error the catizen_ops fails closed (see module docstring)."""
    try:
        evidence_id = new_id("ev")
    except Exception:  # noqa: BLE001
        evidence_id = FALLBACK_EVIDENCE_ID
    try:
        model = str(getattr(classifier, "model", "") or UNKNOWN_MODEL)
    except Exception:  # noqa: BLE001
        model = UNKNOWN_MODEL
    catizen_ops, result = _evaluate(call, classifier, model, thresholds, manifests, evidence_id)
    try:
        _log(
            catizen_ops,
            result,
            call,
            runlog_path=runlog_path,
            run_id=run_id,
            incident_id=incident_id,
            tier=tier,
        )
    except Exception as exc:  # noqa: BLE001 - an unlogged catizen_ops can't be cited: fail closed
        log.error("guard run-log write failed: %s", type(exc).__name__)
        return _unavailable(
            catizen_ops.model, catizen_ops.threshold_version, evidence_id, frozenset(catizen_ops.rules)
        )
    return catizen_ops
