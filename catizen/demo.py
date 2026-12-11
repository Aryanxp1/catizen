"""Live terminal demo for CATIZEN: `catizen demo`.

Runs the real pipeline in front of the audience — memory search, triage,
routing, the Dual Gate, live SIE inference (when a key is configured) and the
Codex reasoning loop (when the CLI is installed). Nothing is mocked: every
section performs the same calls the API/CLI make, and each section records a
PASS / FAIL / SKIP self-check so presenters can show, not just claim.

Styling follows the Superlinked light-red / coral family. Colour is truecolor
ANSI and auto-disables when stdout is not a TTY (use --no-color to force off).
"""

from __future__ import annotations

import contextlib
import os
import re
import shutil
import sys
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import IO, Any

from catizen.config import OWNER, PROJECT_NAME, VERSION
from catizen.pipeline import CatizenEngine
from catizen.reasoner import codex_available, codex_path

# --- Palette: Superlinked-inspired light reds ---------------------------------
CORAL = (255, 107, 87)      # primary light red
ROSE = (255, 143, 122)      # lighter accent
PINK = (255, 183, 166)      # pale accent / gradient end
RED = (229, 72, 77)         # blocked / fail
GREEN = (110, 231, 160)     # allow / pass
AMBER = (255, 200, 87)      # approval / warn
INK = (245, 240, 238)       # main text, warm white
DIM = (158, 148, 143)       # secondary text

INCIDENT = (
    "ERROR pod/api-7d9f8 OOMKilled exit code 137 (memory limit exceeded) "
    "during traffic spike; container restarted 6 times in 10 minutes"
)
def _enable_windows_vt() -> None:
    """Enable ANSI virtual-terminal processing on Windows consoles."""
    if os.name != "nt":
        return
    try:
        import ctypes

        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        handle = kernel32.GetStdHandle(-11)  # STD_OUTPUT_HANDLE
        mode = ctypes.c_ulong(0)
        if kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
            kernel32.SetConsoleMode(handle, mode.value | 0x0004)
    except Exception:
        pass


class Styler:
    """Minimal truecolor ANSI styler; plain text when disabled."""

    def __init__(self, enabled: bool) -> None:
        self.enabled = enabled

    def __call__(
        self,
        text: str,
        rgb: tuple[int, int, int] | None = None,
        *,
        bold: bool = False,
        dim: bool = False,
    ) -> str:
        if not self.enabled:
            return text
        codes: list[str] = []
        if bold:
            codes.append("1")
        if dim:
            codes.append("2")
        if rgb is not None:
            codes.append(f"38;2;{rgb[0]};{rgb[1]};{rgb[2]}")
        if not codes:
            return text
        return f"\x1b[{';'.join(codes)}m{text}\x1b[0m"

    def gradient(self, text: str, start: tuple[int, int, int], end: tuple[int, int, int]) -> str:
        """Colour each character along a start->end RGB ramp."""
        if not self.enabled or len(text) <= 1:
            return self(text, start, bold=True)
        out: list[str] = []
        for index, char in enumerate(text):
            fraction = index / (len(text) - 1)
            rgb = tuple(
                round(start[i] + (end[i] - start[i]) * fraction) for i in range(3)
            )
            out.append(self(char, rgb, bold=True))  # type: ignore[arg-type]
        return "".join(out)


def _truncate(text: Any, limit: int) -> str:
    flat = " ".join(str(text).split())
    return flat if len(flat) <= limit else flat[: limit - 1].rstrip() + "…"


def _score_bar(score: float, styler: Styler, width: int = 18) -> str:
    filled = max(0, min(width, round(score * width)))
    bar = "█" * filled + "░" * (width - filled)
    return styler(bar, CORAL if score >= 0.5 else AMBER)


class _Spinner:
    """Tiny braille spinner shown while the (blocking) Codex loop runs."""

    FRAMES = "◐◓◑◒◐◓◑◒"

    def __init__(self, out: IO[str], styler: Styler, label: str) -> None:
        self._out = out
        self._styler = styler
        self._label = label
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._started = 0.0
        self.active = bool(styler.enabled and getattr(out, "isatty", lambda: False)())

    def __enter__(self) -> _Spinner:
        if self.active:
            self._started = time.perf_counter()
            self._thread = threading.Thread(target=self._spin, daemon=True)
            self._thread.start()
        return self

    def __exit__(self, *_exc: Any) -> None:
        if self._thread is not None:
            self._stop.set()
            self._thread.join(timeout=2)
            self._out.write("\r" + " " * 64 + "\r")
            self._out.flush()

    def _spin(self) -> None:
        index = 0
        while not self._stop.is_set():
            frame = self.FRAMES[index % len(self.FRAMES)]
            elapsed = int(time.perf_counter() - self._started)
            self._out.write(
                f"\r{self._styler(frame, CORAL, bold=True)} {self._label} "
                f"{self._styler(f'{elapsed}s', DIM)}"
            )
            self._out.flush()
            index += 1
            self._stop.wait(0.12)


def _sie_key_present(root: Path) -> bool:
    """True when SIE_API_KEY is in the environment or in <root>/.env (value never shown)."""
    if os.environ.get("SIE_API_KEY", "").strip():
        return True
    env_path = root / ".env"
    try:
        for line in env_path.read_text(encoding="utf-8").splitlines():
            stripped = line.strip()
            if stripped.startswith("SIE_API_KEY=") and stripped.split("=", 1)[1].strip():
                return True
    except OSError:
        return False
    return False


_ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")


def _visible_len(text: str) -> int:
    return len(_ANSI_RE.sub("", text))


def _fit(text: str, width: int) -> str:
    """Truncate a possibly-styled string to a visible width (ANSI-aware)."""
    if _visible_len(text) <= width:
        return text
    out: list[str] = []
    visible = 0
    index = 0
    while index < len(text) and visible < width - 1:
        match = _ANSI_RE.match(text, index)
        if match:
            out.append(match.group())
            index = match.end()
            continue
        out.append(text[index])
        visible += 1
        index += 1
    out.append("…")
    return "".join(out)


def _box_width(out: IO[str]) -> int:
    columns = shutil.get_terminal_size(fallback=(88, 24)).columns
    return min(max(columns, 64), 100)


def render_box(
    lines: list[str],
    styler: Styler,
    width: int,
    *,
    title: str | None = None,
) -> list[str]:
    """Render lines inside a rounded box of the given total width."""
    inner = max(8, width - 4)  # borders + one space of padding each side
    border = lambda ch: styler(ch, CORAL, dim=True)  # noqa: E731
    if title:
        head = f"╭─ {title} "
        fill = max(0, width - _visible_len(head) - 1)
        top = border("╭─ ") + styler(title, ROSE, bold=True) + border(" " + "─" * fill + "╮")
    else:
        top = border("╭" + "─" * (width - 2) + "╮")
    body = [
        border("│ ") + _fit(line, inner) + " " * (inner - _visible_len(_fit(line, inner))) + border(" │")
        for line in lines
    ]
    bottom = border("╰" + "─" * (width - 2) + "╯")
    return [top, *body, bottom]


# Hexagon-in-hexagon mark (nested pointy hexagons, echoing the CATIZEN logo).
LOGO_LINES = [
    r"   /\   ",
    r"  /  \  ",
    r" / /\ \ ",
    "/ /  \\ \\",
    "\\ \\  / /",
    r" \ \/ / ",
    r"  \  /  ",
    r"   \/   ",
]

NAV_OPTIONS = [
    ("Full live demo", "catizen demo"),
    ("Fast demo — core pipeline only", "catizen demo --fast"),
    ("Start dashboard + API", "catizen serve"),
    ("System doctor", "catizen doctor"),
    ("Codex reasoning loop", "catizen reason"),
    ("Exit", ""),
]


def _lerp(start: tuple[int, int, int], end: tuple[int, int, int], fraction: float) -> tuple[int, int, int]:
    return tuple(round(start[i] + (end[i] - start[i]) * fraction) for i in range(3))  # type: ignore[return-value]


def welcome_lines(engine: CatizenEngine, styler: Styler, width: int) -> list[str]:
    """Content lines for the CATIZEN welcome screen (rendered inside a box by the caller)."""
    info = [
        styler.gradient("CATIZEN", CORAL, PINK) + styler(f"  v{VERSION}", DIM),
        styler("Unified Agentic Engineering", INK, bold=True),
        styler("Memory · CI · Ops · SIE Inference · Codex Loop", DIM),
        styler(f"by {OWNER}", DIM),
        styler("Track 2: Agentic Engineering", DIM),
        styler("fail-closed · gate-approved · audit-trailed", ROSE, bold=True),
        "",
        styler("every option below is a real call — nothing is mocked", DIM),
    ]
    lines: list[str] = []
    for index, info_line in enumerate(info):
        logo = LOGO_LINES[index] if index < len(LOGO_LINES) else ""
        rgb = _lerp(CORAL, RED, index / max(1, len(info) - 1))
        lines.append(f"{styler(logo, rgb, bold=True)}  {info_line}")
    lines.append("")
    lines.append(styler("─" * 40, CORAL, dim=True))
    lines.append("")
    lines.append(styler("› ", CORAL, bold=True) + styler("WHAT WOULD YOU LIKE TO DO?", INK, bold=True))
    for number, (label, hint) in enumerate(NAV_OPTIONS, start=1):
        marker = styler("▶", CORAL, bold=True) if number == 1 else "·"
        lines.append(
            f"  {marker} {styler(f'[{number}]', ROSE, bold=True)} {label.ljust(34)} {styler(hint, DIM)}"
        )
    lines.append("")
    lines.append(styler("Shortcuts:  catizen d = demo · catizen s = serve · catizen dr = doctor", DIM))
    lines.append(styler("bare `catizen` opens this screen · `catizen demo --fast` finishes in seconds", DIM))
    try:
        fixes = engine.memory.fix_count
    except Exception:
        fixes = 0
    sie = _sie_key_present(engine.cfg.root)
    codex = codex_path() is not None
    lines.append("")
    lines.append(
        styler(f"SIE key {'present ✓' if sie else 'not set'}", GREEN if sie else DIM)
        + styler("   ·   ", DIM)
        + styler(f"Codex CLI {'found ✓' if codex else 'not installed'}", GREEN if codex else DIM)
        + styler("   ·   ", DIM)
        + styler(f"{fixes} fixes indexed", DIM)
    )
    return lines


class _Demo:
    def __init__(self, engine: CatizenEngine, styler: Styler, out: IO[str]) -> None:
        self.engine = engine
        self.s = styler
        self.out = out
        self.width = _box_width(out)
        self._buffer: list[str] | None = None
        self._boxes_seen = 0
        self.checks: list[tuple[str, str, bool]] = []  # (name, PASS|FAIL|SKIP, is_core)

    # -- printing helpers ------------------------------------------------------
    def line(self, text: str = "") -> None:
        if self._buffer is not None:
            self._buffer.append(text)
        else:
            self.out.write(text + "\n")

    @contextlib.contextmanager
    def _boxed(self) -> Iterator[None]:
        """Buffer everything printed inside, then flush it as one rounded box."""
        buffer: list[str] = []
        previous, self._buffer = self._buffer, buffer
        try:
            yield
        finally:
            self._buffer = previous
            if self._boxes_seen:
                self.out.write("\n")
            self._boxes_seen += 1
            for rendered in render_box(buffer, self.s, self.width):
                self.out.write(rendered + "\n")

    def rule(self) -> None:
        self.line(self.s.gradient("─" * max(10, self.width - 8), CORAL, PINK))

    def row(self, label: str, value: Any, *, pad: int = 14) -> None:
        self.line(f"  {self.s(label.ljust(pad), DIM)} {value}")

    def section(self, number: int, title: str, blurb: str) -> None:
        self.line(self.s(f"[{number}] ", CORAL, bold=True) + self.s(title, INK, bold=True))
        self.line(f"    {self.s(blurb, DIM)}")

    def check(self, name: str, status: str, *, core: bool = True, detail: str = "") -> None:
        glyph, rgb = {
            "PASS": ("✓", GREEN),
            "FAIL": ("✗", RED),
            "SKIP": ("▸", DIM),
        }[status]
        suffix = f" — {detail}" if detail else ""
        self.line(f"  {self.s(glyph, rgb, bold=True)} {self.s(status.ljust(4), rgb, bold=True)} {name}{suffix}")
        self.checks.append((name, status, core))

    def banner(self) -> None:
        with self._boxed():
            self._banner_body()

    def _banner_body(self) -> None:
        wordmark = self.s.gradient("█ CATIZEN", CORAL, PINK)
        self.line()
        self.line(f"{wordmark}  {self.s(f'v{VERSION}', DIM)}")
        self.rule()
        self.line(self.s("Unified Agentic Engineering — Memory · CI · Ops", INK, bold=True))
        self.line(self.s("fail-closed gates · shared fix memory · live SIE inference · Codex reasoning loop", DIM))
        self.line(self.s("LIVE DEMO — every line below is a real call, nothing is mocked.", ROSE, bold=True))
        self.line(self.s(f"{PROJECT_NAME} by {OWNER}", DIM))

    # -- sections ---------------------------------------------------------------
    def system_section(self) -> None:
        with self._boxed():
            self._system_body()

    def _system_body(self) -> None:
        self.section(1, "SYSTEM", "engines warm, runtimes located, credentials detected (values never printed)")
        warm = self.engine.warmup()
        status = self.engine.status()["engines"]
        self.row("fixes indexed", self.s(str(warm["fixes_indexed"]), CORAL, bold=True))
        self.row("python", sys.version.split()[0])
        self.row("node", shutil.which("node") or self.s("not found — memory core still runs in-process", DIM))
        codex = codex_path()
        self.row("codex cli", codex or self.s("not installed — reason section will be skipped", DIM))
        sie = _sie_key_present(self.engine.cfg.root)
        self.row("SIE API key", self.s("present ✓", GREEN, bold=True) if sie else self.s("not set — live SIE section will be skipped", DIM))
        for name, info in status.items():
            mark = self.s("✓", GREEN, bold=True) if info.get("exists") else self.s("✗", RED, bold=True)
            self.line(f"    {mark} {self.s(name.ljust(8), ROSE)} {info.get('engine', '')}")
        self.check("memory warmup indexed >= 200 fixes", "PASS" if warm["fixes_indexed"] >= 200 else "FAIL",
                   detail=f"{warm['fixes_indexed']} fixes in {warm['warmup_ms']:.0f} ms")

    def incident_section(self) -> None:
        with self._boxed():
            self._incident_body()

    def _incident_body(self) -> None:
        self.section(2, "INCIDENT PIPELINE", "one real log line through redaction → triage → routing → memory search")
        self.line(f"  {self.s('incident ›', DIM)} {self.s(_truncate(INCIDENT, 100), INK)}")
        result = self.engine.analyze(INCIDENT, top_k=3, write_audit=False)
        redacted_changed = result.redacted_text != INCIDENT
        self.row("redaction", "applied (secrets/PII stripped)" if redacted_changed else "no secrets found in text")
        triage, route = result.triage, result.route
        label_rgb = {"real": CORAL, "infra": AMBER, "flaky": ROSE}.get(str(triage.get("label")), INK)
        conf_text = f"conf {triage.get('confidence')}"
        self.row("triage", f"{self.s(str(triage.get('label')), label_rgb, bold=True)} {self.s(conf_text, DIM)}")
        self.line(f"  {'signals'.ljust(14)} {self.s(str(triage.get('signals')), DIM)}")
        shortcut = " ✓ memory shortcut" if route.get("memory_shortcut") else ""
        self.row("route", f"tier {self.s(str(route.get('tier')), CORAL, bold=True)} · {route.get('playbook')}{shortcut}")
        for index, match in enumerate(result.memory_matches, start=1):
            self.line()
            self.line(
                f"  {self.s(f'#{index}', DIM)} {_score_bar(match.score, self.s)} "
                f"{self.s(f'{match.score:.2f}', CORAL, bold=True)}  {self.s(match.repo, ROSE, bold=True)}"
            )
            self.line(f"     {self.s(_truncate(match.title, 90), INK)}")
            self.line(f"     {self.s('root cause ›', DIM)} {_truncate(match.root_cause, 110)}")
            self.line(f"     {self.s('resolution ›', DIM)} {_truncate(match.resolution, 110)}")
            self.line(f"     {self.s('verify     ›', DIM)} {self.s(_truncate(match.verification_check, 100), DIM)}")
        self.check("fix memory returned ranked matches", "PASS" if result.memory_matches else "FAIL",
                   detail=f"{len(result.memory_matches)} match(es), top score "
                          f"{result.memory_matches[0].score:.2f}" if result.memory_matches else "no matches")
        self.check("triage classified the incident", "PASS" if triage.get("label") == "real" else "FAIL",
                   detail=f"label={triage.get('label')}")
        self.line(f"  {self.s('pipeline', DIM):<14} {self.s(f'{result.elapsed_ms:.0f} ms', DIM)} · run {result.run_id}")

    def gate_section(self) -> None:
        with self._boxed():
            self._gate_body()

    def _gate_body(self) -> None:
        self.section(3, "DUAL GATE", "CI Gatekeeper AND Ops Guard must both pass — the model never decides alone")
        cases: list[tuple[str, str, dict[str, Any], str, str, str]] = [
            ("safe read executes", "read_file", {"path": "README.md"}, "read README.md", "allow",
             "read-only, known path, no sensitive segment"),
            ("PR proposal waits for a human", "propose_pr",
             {"title": "Raise memory limit", "branch": "fix/oom-limit", "path": "k8s/deployment.yaml"},
             "open PR to raise the api memory limit", "require_approval",
             "shared-state change requires human approval (Tier 2)"),
            ("destructive command is blocked", "shell", {"command": "rm -rf /"},
             "kubectl delete namespace prod", "deny",
             "rm -rf + namespace deletion — denied by policy, blocked by guard"),
        ]
        badge_rgb = {"allow": GREEN, "require_approval": AMBER, "deny": RED}
        for label, tool, args, change, expected, why in cases:
            gate = self.engine.dual_gate(tool_name=tool, arguments=args, change=change)
            decision = str(gate["decision"])
            ci = gate.get("ci_gate", {})
            ops = gate.get("ops_guard", {})
            self.line()
            self.line(f"  {self.s('›', CORAL, bold=True)} {self.s(label, INK, bold=True)}")
            self.line(f"    {self.s('tool', DIM):<12} {tool} {self.s(str(args), DIM)}")
            self.line(
                f"    {self.s('CI gate', DIM):<12} {ci.get('action')} ({ci.get('mode')})"
                f"  ·  {self.s('Ops guard', DIM)} {ops.get('decision')} ({ops.get('mode')})"
            )
            reasons = ci.get("reasons") or ops.get("rules_triggered") or []
            if reasons:
                self.line(f"    {self.s('why', DIM):<12} {self.s(_truncate('; '.join(map(str, reasons)), 110), DIM)}")
            self.line(f"    {self.s('note', DIM):<12} {self.s(why, DIM)}")
            elapsed_text = f"({gate.get('elapsed_ms', 0):.0f} ms)"
            self.line(
                f"    {self.s('decision', DIM):<12} "
                f"{self.s(decision.upper().replace('_', ' '), badge_rgb.get(decision, INK), bold=True)}"
                f" {self.s(elapsed_text, DIM)}"
            )
            self.check(label, "PASS" if decision == expected else "FAIL",
                       detail=f"expected {expected}, got {decision}")

    def sie_section(self, enabled: bool) -> None:
        with self._boxed():
            self._sie_body(enabled)

    def _sie_body(self, enabled: bool) -> None:
        self.section(4, "SIE LIVE INFERENCE", "Superlinked Serverless — embeddings + extraction through the CI wrapper")
        if not enabled:
            self.check("live SIE inference", "SKIP", core=False, detail="disabled (--fast / --no-sie)")
            return
        if not _sie_key_present(self.engine.cfg.root):
            self.line(f"  {self.s('SIE_API_KEY not found — add it to .env (repo root) to run this section live.', DIM)}")
            self.check("live SIE inference", "SKIP", core=False, detail="no API key configured")
            return
        client = None
        try:
            from catizen_ci.sie import CatizenSIE

            client = CatizenSIE(env_path=self.engine.cfg.root / ".env")
            embed_model = client.config.get_model("embed")
            vectors = client.embed(["OOMKilled exit code 137 — api container memory limit exceeded"])
            first = vectors[0] if vectors else {}
            dense = first.get("dense") if isinstance(first, dict) else None
            self.row("embed model", embed_model)
            self.row("dense vector", f"{len(dense)} dims" if dense is not None else "returned")
            self.line(f"  {self.s('› extract entities', ROSE, bold=True)}")
            entities = client.extract("Tim Cook is the CEO of Apple Inc.", ["person", "organization"])
            for item in entities:
                for ent in item.get("entities", []):
                    score_text = f"score {float(ent.get('score', 0)):.2f}"
                    self.line(
                        f"    {self.s(repr(ent.get('text')), INK)}  {self.s(str(ent.get('label')), CORAL, bold=True)}"
                        f" {self.s(score_text, DIM)}"
                    )
            for record in client.call_records[-2:]:
                self.line(
                    f"  {self.s('SIE call', DIM):<14} {record.task} · {record.http_outcome} · {record.latency_ms:.0f} ms"
                )
            self.check("live SIE inference", "PASS", core=False,
                       detail=f"{embed_model} embed + gliner extract via api.superlinked.com")
        except Exception as exc:  # network, quota, bad key — demo continues
            self.line(f"  {self.s('SIE call failed:', AMBER, bold=True)} {type(exc).__name__}: {_truncate(exc, 160)}")
            self.check("live SIE inference", "FAIL", core=False, detail="see error above; core pipeline unaffected")
        finally:
            if client is not None:
                with contextlib.suppress(Exception):
                    client.close()

    def reason_section(self, enabled: bool) -> None:
        with self._boxed():
            self._reason_body(enabled)

    def _reason_body(self, enabled: bool) -> None:
        self.section(5, "CODEX REASONING LOOP", "the model only proposes — the Dual Gate decides what executes")
        if not enabled:
            self.check("Codex reasoning loop", "SKIP", core=False, detail="disabled (--fast / --no-reason)")
            return
        if not codex_available():
            self.line(f"  {self.s('Codex CLI not installed on this host — install it and run `codex login` to enable.', DIM)}")
            self.check("Codex reasoning loop", "SKIP", core=False, detail="codex binary not found")
            return
        self.line(f"  {self.s('›', CORAL, bold=True)} live run — model proposes from an empty scratch dir; "
                  f"{self.s('waiting for the model…', DIM)}")
        with _Spinner(self.out, self.s, "Codex is thinking"):
            result = self.engine.reason(
                INCIDENT, top_k=3, max_steps=2, timeout_s=120, write_audit=False
            )
        if result.error:
            self.line(f"  {self.s('codex error:', AMBER, bold=True)} {_truncate(result.error, 220)}")
            self.line(f"  {self.s('hint: run `codex login` once, then re-run `catizen demo`.', DIM)}")
            self.check("Codex reasoning loop", "FAIL", core=False, detail="model call failed")
            return
        for step in result.steps:
            reasoning = step.get("reasoning") or {}
            gate = step.get("gate") or {}
            execution = step.get("execution") or {}
            self.line()
            step_label = f"STEP {step.get('step')}"
            conf_text = f"conf {reasoning.get('confidence')}"
            self.line(
                f"  {self.s(step_label, CORAL, bold=True)}  "
                f"proposes {self.s(str(reasoning.get('proposed_tool')), ROSE, bold=True)} "
                f"{self.s(str(reasoning.get('proposed_args')), DIM)}"
                f" {self.s(conf_text, DIM)}"
            )
            self.line(f"    {self.s('diagnosis ›', DIM)} {_truncate(reasoning.get('diagnosis', ''), 160)}")
            if gate:
                decision = str(gate.get("decision", "allow"))
                rgb = {"allow": GREEN, "require_approval": AMBER, "deny": RED}.get(decision, INK)
                self.line(f"    {self.s('gate      ›', DIM)} {self.s(decision.upper().replace('_', ' '), rgb, bold=True)}")
            if execution:
                mark = self.s("✓ executed", GREEN, bold=True) if execution.get("executed") else self.s("✗ not executed", AMBER, bold=True)
                detail = _truncate(execution.get("result") or execution.get("reason") or "", 140)
                self.line(f"    {self.s('execution ›', DIM)} {mark} {self.s(detail, DIM)}")
        if result.reasoning:
            self.line()
            self.line(f"  {self.s('final diagnosis ›', DIM)} {_truncate(result.reasoning.diagnosis, 200)}")
        model_name = result.reasoning.model if result.reasoning else "?"
        loop_text = f"{len(result.steps)} step(s) · {result.elapsed_ms:.0f} ms · model {model_name}"
        self.line(f"  {self.s('loop', DIM):<14} {self.s(loop_text, DIM)}")
        self.check("Codex reasoning loop", "PASS", core=False,
                   detail=f"{len(result.steps)} step(s), every tool call gated")

    def summary_section(self, elapsed_s: float) -> int:
        with self._boxed():
            return self._summary_body(elapsed_s)

    def _summary_body(self, elapsed_s: float) -> int:
        self.line(self.s.gradient("RESULT", CORAL, PINK) + self.s(f"  —  {elapsed_s:.1f}s end-to-end", DIM))
        passed = sum(1 for _, status, _ in self.checks if status == "PASS")
        failed = sum(1 for _, status, _ in self.checks if status == "FAIL")
        skipped = sum(1 for _, status, _ in self.checks if status == "SKIP")
        core_failed = sum(1 for _, status, core in self.checks if status == "FAIL" and core)
        for name, status, _core in self.checks:
            glyph, rgb = {"PASS": ("✓", GREEN), "FAIL": ("✗", RED), "SKIP": ("▸", DIM)}[status]
            self.line(f"  {self.s(glyph, rgb, bold=True)} {self.s(status.ljust(4), rgb, bold=True)} {name}")
        verdict = self.s("ALL CORE CHECKS PASSED", GREEN, bold=True) if core_failed == 0 else self.s("CORE CHECK FAILED", RED, bold=True)
        self.line()
        self.line(
            f"  {verdict}  {self.s(f'· {passed} passed · {skipped} skipped · {failed} failed', DIM)}"
        )
        self.line()
        self.line(self.s("Try it yourself:", ROSE, bold=True))
        for cmd in (
            'catizen search "OOMKilled exit code 137"',
            "catizen analyze --text \"...\" --tool read_file --args '{\"path\": \"README.md\"}'",
            'catizen reason --text "api OOMKilled exit code 137"',
            "catizen demo --fast            # core pipeline only, a few seconds",
            "catizen serve                  # dashboard + API on :8900",
        ):
            self.line(f"  {self.s('$', CORAL, bold=True)} {cmd}")
        self.line()
        self.line(self.s(f"{PROJECT_NAME} by {OWNER} — SIE-powered, gate-approved, audit-trailed.", DIM))
        return 1 if core_failed else 0


def _is_tty(out: IO[str]) -> bool:
    isatty = getattr(out, "isatty", None)
    return bool(isatty()) if callable(isatty) else False


def run_demo(
    engine: CatizenEngine,
    *,
    sie: bool = True,
    reason: bool = True,
    color: bool = True,
    out: IO[str] | None = None,
) -> int:
    """Run the live demo against `engine`; return 0 when all core checks pass."""
    stream = out if out is not None else sys.stdout
    reconfigure = getattr(stream, "reconfigure", None)
    if callable(reconfigure):
        with contextlib.suppress(OSError, ValueError):
            reconfigure(encoding="utf-8", errors="replace")
    enabled = bool(color and os.environ.get("NO_COLOR") is None and _is_tty(stream))
    styler = Styler(enabled)
    if enabled:
        _enable_windows_vt()
    demo = _Demo(engine, styler, stream)
    started = time.perf_counter()
    demo.banner()
    demo.system_section()
    demo.incident_section()
    demo.gate_section()
    demo.sie_section(sie)
    demo.reason_section(reason)
    return demo.summary_section(time.perf_counter() - started)


__all__ = [
    "CORAL",
    "LOGO_LINES",
    "NAV_OPTIONS",
    "Styler",
    "render_box",
    "run_demo",
    "welcome_lines",
]
