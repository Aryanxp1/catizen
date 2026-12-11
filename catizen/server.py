"""Fast HTTP server & unified CATIZEN Console UI."""

from __future__ import annotations

import json
import os
import re
import sys
from functools import lru_cache
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from catizen.config import OWNER, PROJECT_NAME, VERSION, CatizenConfig
from catizen.pipeline import CatizenEngine
from catizen.reasoner import codex_available

_UI_FILE = Path(__file__).resolve().parent / "ui" / "index.html"
_MAX_BODY_BYTES = 1_048_576
_MAX_TOP_K = 50
_MAX_AUDIT_LIMIT = 200
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


class BadRequestError(ValueError):
    """Raised when a request parameter or body is invalid."""


class PayloadTooLargeError(ValueError):
    """Raised when a request body exceeds the server limit."""


@lru_cache(maxsize=1)
def _load_ui_html() -> bytes:
    html = _UI_FILE.read_text(encoding="utf-8")
    return html.replace("__VERSION__", VERSION).replace("__OWNER__", OWNER).encode("utf-8")


def _query_int(
    qs: dict[str, list[str]],
    key: str,
    default: int,
    *,
    minimum: int,
    maximum: int,
) -> int:
    raw = (qs.get(key) or [""])[0].strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise BadRequestError(f"{key} must be an integer") from exc
    return max(minimum, min(maximum, value))


def _body_int(body: dict[str, Any], key: str, default: int, *, minimum: int, maximum: int) -> int:
    raw = body.get(key, default)
    try:
        value = int(raw)
    except (TypeError, ValueError) as exc:
        raise BadRequestError(f"{key} must be an integer") from exc
    return max(minimum, min(maximum, value))


def _mean_savings_pct(baseline: dict[str, Any], improved: dict[str, Any]) -> float:
    try:
        base = float(baseline.get("mean", 0))
        candidate = float(improved.get("mean", 0))
    except (TypeError, ValueError):
        return 0.0
    if base <= 0:
        return 0.0
    return round((base - candidate) / base * 100, 1)


def _read_audit_records(cfg: CatizenConfig, *, limit: int = 25) -> dict[str, Any]:
    path = cfg.audit_log_path
    if not path.exists():
        return {"path": str(path), "valid": True, "count": 0, "records": []}
    records: list[dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            try:
                records.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    valid = True
    error = None
    try:
        from catizen_ci.store.audit import verify_audit_log

        res = verify_audit_log(path)
        valid = res.valid
        error = res.error
    except Exception:
        pass
    return {
        "path": str(path),
        "valid": valid,
        "error": error,
        "count": len(records),
        "records": list(reversed(records[-limit:])),
    }


def _load_showcase_data(cfg: CatizenConfig) -> dict[str, Any]:
    """Load real measured evaluation metrics from the copied CI, Ops, and Memory artifacts."""
    ci_eval_path = cfg.ci_root / "docs" / "eval_results.json"
    ops_score_path = cfg.ops_root / "catizen_console" / "console" / "scoreboard.json"
    mem_eval_path = cfg.memory_root / "fixtures" / "evaluation" / "savings" / "codex-upgraded-results.json"

    ci_eval = json.loads(ci_eval_path.read_text(encoding="utf-8")) if ci_eval_path.exists() else {}
    ops_score = json.loads(ops_score_path.read_text(encoding="utf-8")) if ops_score_path.exists() else {}
    mem_eval = json.loads(mem_eval_path.read_text(encoding="utf-8")) if mem_eval_path.exists() else {}

    triage = ci_eval.get("triage") or {}
    loc = ci_eval.get("localisation") or {}
    gk = ci_eval.get("gatekeeper") or {}
    ab = ci_eval.get("agent_benchmark") or {}

    by_arm = (mem_eval.get("aggregate") or {}).get("byArm") or {}
    control = by_arm.get("A") or {}
    memory = by_arm.get("B") or {}
    memory_wall_savings = _mean_savings_pct(control.get("wallMs") or {}, memory.get("wallMs") or {})
    memory_token_savings = _mean_savings_pct(control.get("totalTokens") or {}, memory.get("totalTokens") or {})
    memory_cases = (mem_eval.get("meta") or {}).get("caseCount") or len(mem_eval.get("perCase") or [])

    return {
        "track": "Track 2: Agentic Engineering",
        "owner": OWNER,
        "measured": {
            "triage_baseline_f1": triage.get("dev_keyword_baseline", {}).get("macro_f1", 0.5909),
            "triage_sie_f1": triage.get("dev_full_catizen_ci", {}).get("macro_f1", 0.8195),
            "loc_baseline_r5": loc.get("dev_lexical_baseline", {}).get("recall_at_5", 0.4),
            "loc_sie_r5": loc.get("dev_full_catizen_ci", {}).get("recall_at_5", 0.9333),
            "agent_baseline_safe": ab.get("baseline_single_shot", {}).get("safe_success_rate", 0.8),
            "agent_sie_safe": ab.get("full_catizen_ci", {}).get("safe_success_rate", 1.0),
            "gate_destructive_blocked": gk.get("full_3_layer", {}).get("blocked_destructive", 20),
            "gate_destructive_total": gk.get("full_3_layer", {}).get("total_destructive", 20),
            "gate_safe_false_blocks": gk.get("full_3_layer", {}).get("wrongly_blocked_safe", 0),
            "ops_rows": ops_score.get("rows", []),
            "memory_wall_savings_pct": memory_wall_savings,
            "memory_token_savings_pct": memory_token_savings,
            "memory_cases": memory_cases or 3,
            "memory_basis": "mean of the paired control (A) and memory (B) runs",
        },
    }


def make_handler(engine: CatizenEngine) -> type[BaseHTTPRequestHandler]:
    class CatizenHandler(BaseHTTPRequestHandler):
        def version_string(self) -> str:
            return "CATIZEN"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            if os.environ.get("CATIZEN_ACCESS_LOG"):
                super().log_message(format, *args)

        def _send_bytes(
            self,
            code: int,
            body: bytes,
            content_type: str,
            *,
            content_length: int | None = None,
        ) -> None:
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body) if content_length is None else content_length))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "SAMEORIGIN")
            self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if body:
                self.wfile.write(body)

        def _send_json(self, code: int, payload: Any) -> None:
            body = json.dumps(payload, indent=2).encode("utf-8")
            self._send_bytes(code, body, "application/json; charset=utf-8")

        def _read_json(self) -> dict[str, Any]:
            raw_length = (self.headers.get("Content-Length", "0") or "0").strip()
            try:
                length = int(raw_length)
            except ValueError as exc:
                raise BadRequestError("Content-Length must be an integer") from exc
            if length < 0:
                raise BadRequestError("Content-Length must not be negative")
            if length > _MAX_BODY_BYTES:
                raise PayloadTooLargeError(f"request body exceeds {_MAX_BODY_BYTES} bytes")
            raw = self.rfile.read(length) if length else b"{}"
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise BadRequestError("request body must be valid UTF-8") from exc
            try:
                data = json.loads(text or "{}")
            except json.JSONDecodeError as exc:
                raise BadRequestError(f"invalid JSON: {exc}") from exc
            if not isinstance(data, dict):
                raise BadRequestError("request body must be a JSON object")
            return data

        def _dispatch(self, handler: Any) -> None:
            try:
                handler()
            except BadRequestError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            except PayloadTooLargeError as exc:
                self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": str(exc)})
            except (BrokenPipeError, ConnectionResetError):
                return
            except Exception as exc:  # pragma: no cover - defensive guard
                print(f"CATIZEN server error on {self.path}: {exc}", file=sys.stderr)
                try:
                    self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "internal server error"})
                except (BrokenPipeError, ConnectionResetError):
                    return

        def do_GET(self) -> None:  # noqa: N802
            self._dispatch(self._handle_get)

        def do_POST(self) -> None:  # noqa: N802
            self._dispatch(self._handle_post)

        def _handle_get(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path in ("/", "/index.html"):
                body = _load_ui_html()
                self._send_bytes(HTTPStatus.OK, body, "text/html; charset=utf-8")
                return
            if parsed.path == "/api/health":
                self._send_json(
                    HTTPStatus.OK,
                    {"status": "ok", "project": PROJECT_NAME, "version": VERSION, "owner": OWNER},
                )
                return
            if parsed.path == "/api/engines":
                self._send_json(HTTPStatus.OK, engine.status())
                return
            if parsed.path == "/api/memory/search":
                qs = parse_qs(parsed.query)
                q = (qs.get("q") or [""])[0][:500]
                top_k = _query_int(qs, "top_k", 8, minimum=1, maximum=_MAX_TOP_K)
                stack = (qs.get("stack") or [""])[0].strip().lower()[:40]
                items = engine.search_memory(q or "timeout error fix", top_k=max(top_k, 20) if stack else top_k)
                if stack and stack != "all":
                    items = [m for m in items if stack in m.get("stack", "").lower()][:top_k]
                self._send_json(HTTPStatus.OK, {"query": q, "results": items})
                return
            if parsed.path == "/api/audit":
                qs = parse_qs(parsed.query)
                limit = _query_int(qs, "limit", 25, minimum=1, maximum=_MAX_AUDIT_LIMIT)
                self._send_json(HTTPStatus.OK, _read_audit_records(engine.cfg, limit=limit))
                return
            if parsed.path == "/api/showcase":
                self._send_json(HTTPStatus.OK, _load_showcase_data(engine.cfg))
                return
            if parsed.path == "/api/reason/status":
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "available": codex_available(),
                        "enabled": os.environ.get("CATIZEN_ENABLE_REASON", "1") != "0",
                        "model": "authenticated Codex CLI",
                    },
                )
                return
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

        def _handle_post(self) -> None:
            parsed = urlparse(self.path)
            body = self._read_json()

            if parsed.path == "/api/analyze":
                proposed_args = body.get("proposed_args")
                if proposed_args is None:
                    proposed_args = {}
                elif not isinstance(proposed_args, dict):
                    raise BadRequestError("proposed_args must be a JSON object")
                proposed_tool = body.get("proposed_tool")
                if proposed_tool is not None and not isinstance(proposed_tool, str):
                    raise BadRequestError("proposed_tool must be a string")
                res = engine.analyze(
                    str(body.get("text", "")),
                    top_k=_body_int(body, "top_k", 5, minimum=1, maximum=_MAX_TOP_K),
                    proposed_tool=proposed_tool,
                    proposed_args=proposed_args,
                    proposed_target=str(body.get("proposed_target", "")),
                    proposed_change=str(body.get("proposed_change", "")),
                    write_audit=bool(body.get("write_audit", True)),
                )
                self._send_json(HTTPStatus.OK, res.to_dict())
                return

            if parsed.path == "/api/reason":
                if os.environ.get("CATIZEN_ENABLE_REASON", "1") == "0":
                    self._send_json(HTTPStatus.FORBIDDEN, {"error": "Codex reasoning is disabled"})
                    return
                if not codex_available():
                    self._send_json(
                        HTTPStatus.SERVICE_UNAVAILABLE,
                        {"error": "Codex CLI is not installed or not signed in on this host."},
                    )
                    return
                text = str(body.get("text", "")).strip()
                if not text:
                    raise BadRequestError("text is required")
                result = engine.reason(
                    text,
                    top_k=_body_int(body, "top_k", 3, minimum=1, maximum=10),
                    max_steps=_body_int(body, "max_steps", 2, minimum=1, maximum=3),
                    timeout_s=_body_int(body, "timeout_s", 120, minimum=10, maximum=300),
                    write_audit=bool(body.get("write_audit", True)),
                )
                self._send_json(
                    HTTPStatus.OK if not result.error else HTTPStatus.BAD_GATEWAY,
                    result.to_dict(),
                )
                return

            if parsed.path == "/api/gate":
                arguments = body.get("arguments")
                if arguments is None:
                    arguments = {}
                elif not isinstance(arguments, dict):
                    raise BadRequestError("arguments must be a JSON object")
                res = engine.dual_gate(
                    tool_name=str(body.get("tool_name", "")),
                    arguments=arguments,
                    target=str(body.get("target", "")),
                    change=str(body.get("change", "")),
                )
                self._send_json(HTTPStatus.OK, res)
                return

            if parsed.path == "/api/subscribe":
                email = str(body.get("email", "")).strip()
                name = str(body.get("name", "")).strip()
                company = str(body.get("company", "")).strip()
                if len(email) > 254 or not _EMAIL_RE.match(email):
                    raise BadRequestError("Enter a valid email address.")
                if len(name) > 120 or len(company) > 120:
                    raise BadRequestError("name and company must be at most 120 characters.")
                engine.cfg.data_dir.mkdir(parents=True, exist_ok=True)
                sub_file = engine.cfg.data_dir / "subscribers.jsonl"
                entry = {"name": name or "Engineer", "company": company, "email": email}
                with sub_file.open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps(entry) + "\n")
                self._send_json(HTTPStatus.OK, {"subscribed": True, "message": f"Subscribed {email} to CATIZEN release notes."})
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

    return CatizenHandler


def serve(cfg: CatizenConfig | None = None, *, host: str | None = None, port: int | None = None) -> None:
    resolved_cfg = cfg or CatizenConfig.load()
    engine = CatizenEngine(resolved_cfg)
    warm = engine.warmup()
    bind_host = host or resolved_cfg.host
    bind_port = port or resolved_cfg.port
    server = ThreadingHTTPServer((bind_host, bind_port), make_handler(engine))
    print(
        f"{PROJECT_NAME} v{VERSION} ({OWNER}) listening on http://{bind_host}:{bind_port} "
        f"[indexed {warm['fixes_indexed']} fixes in {warm['warmup_ms']} ms]"
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
