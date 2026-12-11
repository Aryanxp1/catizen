"""Unified CLI for CATIZEN by Aryan Vishwakarma."""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import shutil
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from catizen.config import OWNER, PROJECT_NAME, VERSION, CatizenConfig
from catizen.demo import INCIDENT, Styler, _box_width, render_box, run_demo, welcome_lines
from catizen.pipeline import CatizenEngine
from catizen.server import serve


def _cmd_info(engine: CatizenEngine) -> int:
    print(json.dumps(engine.status(), indent=2))
    return 0


def _cmd_doctor(engine: CatizenEngine) -> int:
    warm = engine.warmup()
    st = engine.status()
    report = {
        "project": PROJECT_NAME,
        "version": VERSION,
        "owner": OWNER,
        "runtime": {
            "python": sys.version.split()[0],
            "node": shutil.which("node"),
            "uv": shutil.which("uv"),
            "codex": shutil.which("codex"),
        },
        "warmup": warm,
        "engines": st["engines"],
    }
    print(json.dumps(report, indent=2))
    ok = all(e["exists"] for e in st["engines"].values())
    return 0 if ok else 1


def _cmd_search(engine: CatizenEngine, query: str, top_k: int) -> int:
    results = engine.search_memory(query, top_k=top_k)
    print(json.dumps({"query": query, "count": len(results), "results": results}, indent=2))
    return 0


def _parse_args_json(raw_json: str) -> dict[str, Any]:
    if not raw_json or not raw_json.strip():
        return {}
    try:
        parsed = json.loads(raw_json)
        return parsed if isinstance(parsed, dict) else {"value": parsed}
    except json.JSONDecodeError:
        return {"raw": raw_json}


def _cmd_analyze(
    engine: CatizenEngine,
    *,
    text: str,
    file_path: Path | None,
    tool: str | None,
    args_json: str,
    no_audit: bool,
) -> int:
    payload_text = file_path.read_text(encoding="utf-8") if file_path else text
    parsed_args = _parse_args_json(args_json)
    result = engine.analyze(
        payload_text,
        proposed_tool=tool,
        proposed_args=parsed_args,
        write_audit=not no_audit,
    )
    print(json.dumps(result.to_dict(), indent=2))
    return 0


def _cmd_reason(
    engine: CatizenEngine,
    *,
    text: str,
    file_path: Path | None,
    top_k: int,
    steps: int,
    timeout: int,
    no_audit: bool,
) -> int:
    payload_text = file_path.read_text(encoding="utf-8") if file_path else text
    if not payload_text.strip():
        print("error: provide --text or --file", file=sys.stderr)
        return 2
    result = engine.reason(
        payload_text,
        top_k=top_k,
        max_steps=steps,
        timeout_s=timeout,
        write_audit=not no_audit,
    )
    print(json.dumps(result.to_dict(), indent=2))
    return 1 if result.error else 0


def _cmd_gate(engine: CatizenEngine, *, tool: str, args_json: str, target: str, change: str) -> int:
    parsed_args = _parse_args_json(args_json)
    res = engine.dual_gate(tool_name=tool, arguments=parsed_args, target=target, change=change)
    print(json.dumps(res, indent=2))
    return 0 if res["allowed"] else 2


def _stream_is_tty(stream: object) -> bool:
    isatty = getattr(stream, "isatty", None)
    if not callable(isatty):
        return False
    with contextlib.suppress(Exception):
        return bool(isatty())
    return False


def _ask(out: object, input_fn: object, prompt: str) -> str:
    out.write(prompt)  # type: ignore[attr-defined]
    out.flush()  # type: ignore[attr-defined]
    return str(input_fn())  # type: ignore[operator]


def _welcome_loop(engine: CatizenEngine, cfg: CatizenConfig, *, out, input_fn, interactive: bool, color: bool) -> int:
    """CATIZEN welcome screen: boxed logo + numbered menu (like Claude Code's start screen).

    Non-interactive when stdin is not a TTY: prints the screen once and exits.
    """
    reconfigure = getattr(out, "reconfigure", None)
    if callable(reconfigure):
        with contextlib.suppress(OSError, ValueError):
            reconfigure(encoding="utf-8", errors="replace")
    styler = Styler(bool(color and os.environ.get("NO_COLOR") is None and _stream_is_tty(out)))
    if styler.enabled:
        from catizen.demo import _enable_windows_vt

        _enable_windows_vt()
    width = _box_width(out)

    def _serve() -> int:
        with contextlib.suppress(KeyboardInterrupt):
            serve(cfg, host=None, port=None)
        return 0

    def _reason_from_prompt() -> int:
        text = _ask(out, input_fn, "  incident text (blank = OOMKilled demo incident): ").strip() or INCIDENT
        return _cmd_reason(engine, text=text, file_path=None, top_k=3, steps=2, timeout=120, no_audit=False)

    actions = {
        1: lambda: run_demo(engine, sie=True, reason=True, color=styler.enabled, out=out),
        2: lambda: run_demo(engine, sie=False, reason=False, color=styler.enabled, out=out),
        3: _serve,
        4: lambda: _cmd_doctor(engine),
        5: _reason_from_prompt,
    }
    while True:
        for rendered in render_box(welcome_lines(engine, styler, width), styler, width):
            out.write(rendered + "\n")
        if not interactive:
            return 0
        try:
            choice = _ask(out, input_fn, "  Select option [1-6] (Enter = full demo): ").strip()
        except (EOFError, KeyboardInterrupt):
            out.write("\n")
            return 0
        if not choice:
            choice = "1"
        if choice == "6":
            return 0
        action = actions.get(int(choice)) if choice.isdigit() else None
        if action is None:
            out.write("  Please enter a number between 1 and 6.\n\n")
            continue
        out.write("\n")
        with contextlib.suppress(KeyboardInterrupt):
            action()
        out.write("\n")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="catizen",
        description=f"{PROJECT_NAME} v{VERSION} — Unified Agentic Engineering Engine by {OWNER}",
        epilog="Shortcuts: catizen d = demo · s = serve · dr = doctor · r = reason · bare `catizen` opens the welcome screen",
    )
    p.add_argument("--version", action="version", version=f"%(prog)s {VERSION}")
    sub = p.add_subparsers(dest="command", required=False)

    sub.add_parser("info", help="Show CATIZEN ownership and combined subsystem metadata")
    sub.add_parser("doctor", aliases=["dr"], help="Verify CATIZEN Memory, CI, and Ops subsystems and runtimes")

    s_search = sub.add_parser("search", help="Search CATIZEN shared fix memory")
    s_search.add_argument("query", help="Symptom, stack trace, or bug description")
    s_search.add_argument("--top-k", type=int, default=5)

    s_analyze = sub.add_parser("analyze", help="Run the unified 5-stage CATIZEN pipeline")
    s_analyze.add_argument("--text", default="", help="Log/error/incident text")
    s_analyze.add_argument("--file", type=Path, help="Read input text from file")
    s_analyze.add_argument("--tool", help="Optional proposed tool call to gate")
    s_analyze.add_argument("--args", default="{}", help="JSON arguments for proposed tool")
    s_analyze.add_argument("--no-audit", action="store_true", help="Skip writing audit log")

    s_reason = sub.add_parser("reason", aliases=["r"], help="Run the real Codex-powered agent loop (read-only)")
    s_reason.add_argument("--text", default="", help="Log/error/incident text")
    s_reason.add_argument("--file", type=Path, help="Read input text from file")
    s_reason.add_argument("--top-k", type=int, default=3, help="Memory matches supplied to the model")
    s_reason.add_argument("--steps", type=int, default=2, help="Maximum model/tool steps (1-3)")
    s_reason.add_argument("--timeout", type=int, default=120, help="Per-step Codex timeout in seconds")
    s_reason.add_argument("--no-audit", action="store_true", help="Skip writing audit log")

    s_gate = sub.add_parser("gate", help="Run dual CATIZEN safety gate")
    s_gate.add_argument("--tool", required=True)
    s_gate.add_argument("--args", default="{}")
    s_gate.add_argument("--target", default="")
    s_gate.add_argument("--change", default="")

    s_demo = sub.add_parser(
        "demo",
        aliases=["d"],
        help="Live colour demo: memory, Dual Gate, SIE inference and the Codex loop",
    )
    s_demo.add_argument("--fast", action="store_true", help="Core pipeline only (skip SIE + Codex), a few seconds")
    s_demo.add_argument("--no-sie", action="store_true", help="Skip the live SIE inference section")
    s_demo.add_argument("--no-reason", action="store_true", help="Skip the Codex reasoning loop section")
    s_demo.add_argument("--no-color", action="store_true", help="Disable ANSI colour output")

    s_serve = sub.add_parser("serve", aliases=["s"], help="Start the CATIZEN Unified Dashboard & HTTP API")
    s_serve.add_argument("--host", default=None, help="Bind host (defaults to HOST env, 0.0.0.0 on Render, or 127.0.0.1)")
    s_serve.add_argument("--port", type=int, default=None, help="Bind port (defaults to PORT env or 8900)")

    s_mem = sub.add_parser("memory", help="Forward subcommand directly to CATIZEN Memory CLI")
    s_mem.add_argument("engine_args", nargs=argparse.REMAINDER)

    s_ci = sub.add_parser("ci", help="Forward subcommand directly to CATIZEN CI CLI")
    s_ci.add_argument("engine_args", nargs=argparse.REMAINDER)

    s_ops = sub.add_parser("ops", help="Forward subcommand directly to CATIZEN Ops CLI")
    s_ops.add_argument("engine_args", nargs=argparse.REMAINDER)

    return p


def main(argv: Sequence[str] | None = None) -> int:
    raw = list(argv) if argv is not None else sys.argv[1:]
    if raw and raw[0] in ("memory", "ci", "ops"):
        engine = CatizenEngine(CatizenConfig.load())
        target, rest = raw[0], raw[1:]
        if target == "memory":
            return engine.memory.run_cli(rest)
        if target == "ci":
            return engine.ci.run_cli(rest)
        return engine.ops.run_cli(rest)

    parser = build_parser()
    ns = parser.parse_args(raw)
    cfg = CatizenConfig.load()
    engine = CatizenEngine(cfg)

    ns.command = {"d": "demo", "s": "serve", "dr": "doctor", "r": "reason"}.get(ns.command, ns.command)
    if not ns.command:
        return _welcome_loop(
            engine,
            cfg,
            out=sys.stdout,
            input_fn=input,
            interactive=_stream_is_tty(sys.stdin),
            color=True,
        )
    if ns.command == "info":
        return _cmd_info(engine)
    if ns.command == "doctor":
        return _cmd_doctor(engine)
    if ns.command == "search":
        return _cmd_search(engine, ns.query, ns.top_k)
    if ns.command == "analyze":
        return _cmd_analyze(
            engine,
            text=ns.text,
            file_path=ns.file,
            tool=ns.tool,
            args_json=ns.args,
            no_audit=ns.no_audit,
        )
    if ns.command == "reason":
        return _cmd_reason(
            engine,
            text=ns.text,
            file_path=ns.file,
            top_k=ns.top_k,
            steps=ns.steps,
            timeout=ns.timeout,
            no_audit=ns.no_audit,
        )
    if ns.command == "gate":
        return _cmd_gate(
            engine,
            tool=ns.tool,
            args_json=ns.args,
            target=ns.target,
            change=ns.change,
        )
    if ns.command == "demo":
        return run_demo(
            engine,
            sie=not (ns.no_sie or ns.fast),
            reason=not (ns.no_reason or ns.fast),
            color=not ns.no_color,
        )
    if ns.command == "serve":
        serve(cfg, host=ns.host, port=ns.port)
        return 0
    return 1
