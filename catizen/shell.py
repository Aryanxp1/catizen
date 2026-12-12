"""Interactive CATIZEN shell: `catizen` with no arguments.

The header is drawn once at the top of the screen. Everything after it is a
slash-command prompt: typing `/` opens a dropdown of the available commands
(prompt_toolkit), and results scroll below the header instead of redrawing it.

Without prompt_toolkit, or without a TTY, the shell degrades to a plain
`input()` prompt (TTY) or prints the header and command list once (pipe).
"""

from __future__ import annotations

import contextlib
import difflib
import os
import shutil
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import IO, Any

from catizen.config import OWNER, VERSION, CatizenConfig
from catizen.demo import (
    AMBER,
    CORAL,
    DIM,
    GREEN,
    INCIDENT,
    INK,
    PINK,
    RED,
    ROSE,
    Styler,
    _box_width,
    _enable_windows_vt,
    _is_tty,
    _score_bar,
    _sie_key_present,
    _Spinner,
    _truncate,
    render_box,
    run_demo,
)
from catizen.pipeline import CatizenEngine
from catizen.reasoner import codex_available, codex_path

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

CLEAR_SCREEN = "\x1b[2J\x1b[3J\x1b[H"


@dataclass(frozen=True)
class Command:
    name: str
    summary: str
    usage: str = ""
    aliases: tuple[str, ...] = ()

    @property
    def takes_args(self) -> bool:
        return bool(self.usage)


COMMANDS: tuple[Command, ...] = (
    Command("demo", "Full live demo: memory, Dual Gate, SIE, Codex (~30s)", aliases=("d",)),
    Command("fast", "Core demo only: memory, triage, Dual Gate (~2s)", aliases=("f",)),
    Command("search", "Search the shared fix memory", "<symptom>"),
    Command("analyze", "Run the 5-stage pipeline on an incident", "<incident>", ("a",)),
    Command("reason", "Codex reasoning loop (blank = demo incident)", "[incident]", ("r",)),
    Command("doctor", "Check engines, runtimes and credentials", aliases=("dr",)),
    Command("serve", "Start the dashboard + API (Ctrl+C to stop)", aliases=("s",)),
    Command("clear", "Clear the screen and redraw the header", aliases=("cls",)),
    Command("help", "Show all commands", aliases=("?",)),
    Command("exit", "Leave the shell", aliases=("quit", "q")),
)


def resolve_command(token: str, *, allow_prefix: bool = True) -> Command | None:
    """Match a command by name, alias, or (optionally) a unique name prefix."""
    needle = token.strip().lstrip("/").lower()
    if not needle:
        return None
    for command in COMMANDS:
        if needle == command.name or needle in command.aliases:
            return command
    if allow_prefix:
        matches = [c for c in COMMANDS if c.name.startswith(needle)]
        if len(matches) == 1:
            return matches[0]
    return None


def suggest_commands(token: str) -> list[str]:
    needle = token.strip().lstrip("/").lower()
    names = [c.name for c in COMMANDS]
    close = difflib.get_close_matches(needle, names, n=3, cutoff=0.5)
    prefixed = [n for n in names if needle and n.startswith(needle)]
    return list(dict.fromkeys([*prefixed, *close]))[:3]


def build_completer() -> Any:
    """prompt_toolkit completer that powers the `/` dropdown."""
    from prompt_toolkit.completion import Completer, Completion
    from prompt_toolkit.formatted_text import FormattedText

    class SlashCompleter(Completer):
        def get_completions(self, document, complete_event):  # type: ignore[no-untyped-def]
            text = document.text_before_cursor
            if not text.startswith("/") or any(ch.isspace() for ch in text):
                return
            needle = text[1:].lower()
            for command in COMMANDS:
                names = (command.name, *command.aliases)
                if needle and not any(n.startswith(needle) for n in names):
                    continue
                label = [("class:cmd", f"/{command.name}")]
                if command.usage:
                    label.append(("class:arg", f" {command.usage}"))
                yield Completion(
                    f"/{command.name}" + (" " if command.takes_args else ""),
                    start_position=-len(text),
                    display=FormattedText(label),
                    display_meta=command.summary,
                )

    return SlashCompleter()


def _lerp(start: tuple[int, int, int], end: tuple[int, int, int], fraction: float) -> tuple[int, int, int]:
    return tuple(round(start[i] + (end[i] - start[i]) * fraction) for i in range(3))  # type: ignore[return-value]


def _fix_count(engine: CatizenEngine) -> int:
    try:
        return int(engine.memory.fix_count)
    except Exception:
        return 0


def status_chips(engine: CatizenEngine, s: Styler) -> str:
    sie = _sie_key_present(engine.cfg.root)
    items = [
        ("SIE key", sie),
        ("Codex CLI", codex_path() is not None),
        ("Node", shutil.which("node") is not None),
    ]
    parts = [
        s("●" if ok else "○", GREEN if ok else DIM) + " " + s(name, INK if ok else DIM)
        for name, ok in items
    ]
    parts.append(s("● ", CORAL) + s(f"{_fix_count(engine)} fixes indexed", INK))
    return "   ".join(parts)


def header_lines(engine: CatizenEngine, s: Styler) -> list[str]:
    """The one-time header: logo, tagline, quick start and live status."""
    info = [
        s.gradient("CATIZEN", CORAL, PINK) + s(f"  v{VERSION}", DIM),
        s("Unified Agentic Engineering", INK, bold=True),
        s("Memory · CI · Ops · SIE Inference · Codex Loop", DIM),
        s(f"by {OWNER}", DIM),
        s("Track 2: Agentic Engineering", DIM),
        s("fail-closed · gate-approved · audit-trailed", ROSE, bold=True),
        "",
        s("every command is a real call, nothing is mocked", DIM),
    ]
    lines: list[str] = []
    for index, info_line in enumerate(info):
        logo = LOGO_LINES[index] if index < len(LOGO_LINES) else ""
        rgb = _lerp(CORAL, RED, index / max(1, len(info) - 1))
        lines.append(f"{s(logo, rgb, bold=True)}  {info_line}")
    lines.append("")
    lines.append(
        s("› ", CORAL, bold=True)
        + s("Type ", DIM)
        + s("/", ROSE, bold=True)
        + s(" to open the command menu", DIM)
        + s("   ↑↓ choose · Tab or Enter to run", DIM)
    )
    lines.append(
        s("› ", CORAL, bold=True)
        + s("Try ", DIM)
        + "  ".join(s(f"/{name}", ROSE, bold=True) for name in ("demo", "fast", "doctor", "reason"))
        + s("   or   ", DIM)
        + s("/search <symptom>", ROSE, bold=True)
    )
    lines.append("")
    lines.append(status_chips(engine, s))
    return lines


def command_table_lines(s: Styler) -> list[str]:
    lines: list[str] = []
    for command in COMMANDS:
        head = f"/{command.name}" + (f" {command.usage}" if command.usage else "")
        alias = f"/{min(command.aliases, key=len)}" if command.aliases else ""
        lines.append(
            f"  {s(head.ljust(20), ROSE, bold=True)} {s(alias.ljust(5), DIM)}  {command.summary}"
        )
    return lines


class Shell:
    def __init__(
        self,
        engine: CatizenEngine,
        cfg: CatizenConfig,
        *,
        out: IO[str],
        color: bool = True,
        input_fn: Callable[[], str] | None = None,
    ) -> None:
        self.engine = engine
        self.cfg = cfg
        self.out = out
        self._input_fn = input_fn
        self.s = Styler(bool(color and os.environ.get("NO_COLOR") is None and _is_tty(out)))
        self._session: Any = None
        self._handlers: dict[str, Callable[[str], None]] = {
            "demo": lambda _arg: self._run_demo(full=True),
            "fast": lambda _arg: self._run_demo(full=False),
            "search": self._search,
            "analyze": self._analyze,
            "reason": self._reason,
            "doctor": lambda _arg: self._doctor(),
            "serve": lambda _arg: self._serve(),
            "clear": lambda _arg: self._draw_header(clear=True),
            "help": lambda _arg: self._help(),
        }

    # -- output helpers --------------------------------------------------------
    @property
    def width(self) -> int:
        return _box_width(self.out)

    def write(self, text: str = "") -> None:
        self.out.write(text + "\n")

    def box(self, lines: list[str], title: str | None = None) -> None:
        for rendered in render_box(lines, self.s, self.width, title=title):
            self.write(rendered)

    def _row(self, label: str, value: Any, pad: int = 12) -> str:
        return f"  {self.s(label.ljust(pad), DIM)} {value}"

    # -- screens ---------------------------------------------------------------
    def _draw_header(self, *, clear: bool = False) -> None:
        if clear and self.s.enabled:
            self.out.write(CLEAR_SCREEN)
        self.box(header_lines(self.engine, self.s))
        self.write()

    def _help(self) -> None:
        self.box(command_table_lines(self.s), title="COMMANDS")

    # -- prompt ----------------------------------------------------------------
    def _build_session(self) -> Any:
        from prompt_toolkit import PromptSession
        from prompt_toolkit.application import get_app
        from prompt_toolkit.filters import completion_is_selected, has_completions
        from prompt_toolkit.history import InMemoryHistory
        from prompt_toolkit.key_binding import KeyBindings
        from prompt_toolkit.styles import Style

        bindings = KeyBindings()

        @bindings.add("enter", filter=has_completions & ~completion_is_selected)
        def _accept_first(event):  # type: ignore[no-untyped-def]
            # "/do" + Enter runs the first match instead of failing on a partial name.
            buffer = event.current_buffer
            state = buffer.complete_state
            if state is None or not state.completions:
                buffer.validate_and_handle()
                return
            completion = state.completions[0]
            buffer.apply_completion(completion)
            if not completion.text.endswith(" "):
                buffer.validate_and_handle()

        def toolbar():  # type: ignore[no-untyped-def]
            text = get_app().current_buffer.text
            if text.startswith("/"):
                command = resolve_command(text.split(" ", 1)[0], allow_prefix=False)
                if command is not None and " " in text:
                    usage = f"/{command.name} {command.usage}".rstrip()
                    return [("class:bottom-toolbar.text", f" {usage}  ·  {command.summary} ")]
            return [
                (
                    "class:bottom-toolbar.text",
                    " / commands · ↑↓ history · Tab complete · Ctrl+C cancel · Ctrl+D exit ",
                )
            ]

        style = Style.from_dict(
            {
                "prompt": "#ff6b57 bold",
                "bottom-toolbar": "bg:#2b2024 #9e948f noreverse",
                "bottom-toolbar.text": "bg:#2b2024 #9e948f noreverse",
                "completion-menu": "bg:#2b2024 #f5f0ee",
                "completion-menu.completion": "bg:#2b2024 #f5f0ee",
                "completion-menu.completion.current": "bg:#ff6b57 #1a1214 bold",
                "completion-menu.meta.completion": "bg:#2b2024 #9e948f",
                "completion-menu.meta.completion.current": "bg:#ff8f7a #1a1214",
                "cmd": "bold",
                "arg": "#9e948f",
                "scrollbar.background": "bg:#2b2024",
                "scrollbar.button": "bg:#ff6b57",
            }
        )
        return PromptSession(
            message=[("class:prompt", "› ")],
            completer=build_completer(),
            complete_while_typing=True,
            history=InMemoryHistory(),
            key_bindings=bindings,
            bottom_toolbar=toolbar,
            style=style,
            reserve_space_for_menu=len(COMMANDS) + 1,
            enable_history_search=False,
        )

    def _read(self) -> str:
        if self._input_fn is not None:
            self.out.write("› ")
            self.out.flush()
            return str(self._input_fn())
        if self._session is not None:
            return str(self._session.prompt())
        self.out.write("› ")
        self.out.flush()
        return input()

    # -- dispatch --------------------------------------------------------------
    def dispatch(self, raw: str) -> bool:
        """Run one input line. Returns False when the shell should exit."""
        line = raw.strip()
        if not line:
            return True
        head, _, arg = line.partition(" ")
        arg = arg.strip()
        if line.startswith("/"):
            if head == "/":
                self._help()
                return True
            command = resolve_command(head)
        else:
            command = resolve_command(head, allow_prefix=False)
            if command is None:
                self.write(self.s("  Commands start with /. Type / to see them.", DIM))
                return True
        if command is None:
            hints = suggest_commands(head)
            tip = f" Did you mean {', '.join('/' + h for h in hints)}?" if hints else " Type / to see the commands."
            self.write(self.s(f"  Unknown command {head}.{tip}", AMBER))
            return True
        if command.name == "exit":
            return False
        self.write()
        started = time.perf_counter()
        try:
            self._handlers[command.name](arg)
        except KeyboardInterrupt:
            self.write(self.s("  interrupted", AMBER))
        except Exception as exc:  # keep the shell alive on any command failure
            self.write(f"  {self.s('error', RED, bold=True)} {type(exc).__name__}: {_truncate(exc, 200)}")
        elapsed = time.perf_counter() - started
        if command.name not in ("clear", "help"):
            self.write(self.s(f"  ↳ /{command.name} finished in {elapsed_text(elapsed)}", DIM))
        self.write()
        return True

    def run(self, *, interactive: bool) -> int:
        use_session = interactive and self._input_fn is None and _is_tty(self.out)
        note = ""
        if use_session:
            try:
                self._session = self._build_session()
            except Exception:  # prompt_toolkit missing or this console has no screen buffer
                self._session = None
                note = (
                    "  (dropdown menu unavailable on this console — plain prompt in use;"
                    " type /commands directly, e.g. /demo)"
                )
        self._draw_header(clear=interactive)
        if not interactive:
            self._help()
            return 0
        if note:
            self.write(self.s(note, DIM))
            self.write()
        while True:
            try:
                line = self._read()
            except EOFError:
                break
            except KeyboardInterrupt:
                self.write(self.s("  press Ctrl+D or type /exit to quit", DIM))
                continue
            if not self.dispatch(line):
                break
        self.write(self.s("  Goodbye.", DIM))
        return 0

    # -- commands --------------------------------------------------------------
    def _run_demo(self, *, full: bool) -> None:
        run_demo(
            self.engine,
            sie=full,
            reason=full,
            color=self.s.enabled,
            out=self.out,
            banner=False,
        )

    def _match_lines(self, matches: list[Any]) -> list[str]:
        lines: list[str] = []
        for index, match in enumerate(matches, start=1):
            if index > 1:
                lines.append("")
            lines.append(
                f"  {self.s(f'#{index}', DIM)} {_score_bar(match.score, self.s)} "
                f"{self.s(f'{match.score:.2f}', CORAL, bold=True)}  {self.s(match.repo, ROSE, bold=True)}"
            )
            lines.append(f"     {self.s(_truncate(match.title, 90), INK)}")
            lines.append(f"     {self.s('root cause ›', DIM)} {_truncate(match.root_cause, 110)}")
            lines.append(f"     {self.s('resolution ›', DIM)} {_truncate(match.resolution, 110)}")
            lines.append(f"     {self.s('verify     ›', DIM)} {self.s(_truncate(match.verification_check, 100), DIM)}")
        return lines

    def _need_text(self, command: str, arg: str) -> bool:
        if arg:
            return True
        spec = resolve_command(command, allow_prefix=False)
        usage = f"/{command} {spec.usage}" if spec else f"/{command}"
        self.write(self.s(f"  usage: {usage}", AMBER))
        return False

    def _search(self, arg: str) -> None:
        if not self._need_text("search", arg):
            return
        matches = self.engine.memory.search_fixes(self.engine.ci.redact(arg), top_k=5)
        if not matches:
            self.box([self.s("  no matching fixes found", DIM)], title="MEMORY SEARCH")
            return
        self.box(self._match_lines(list(matches)), title=f"MEMORY SEARCH · {len(matches)} match(es)")

    def _analyze(self, arg: str) -> None:
        if not self._need_text("analyze", arg):
            return
        result = self.engine.analyze(arg, top_k=3, write_audit=True)
        triage, route, gate = result.triage, result.route, result.gate
        label_rgb = {"real": CORAL, "infra": AMBER, "flaky": ROSE}.get(str(triage.get("label")), INK)
        decision = str(gate.get("decision", "allow"))
        decision_rgb = {"allow": GREEN, "require_approval": AMBER, "deny": RED}.get(decision, INK)
        lines = [
            self._row("redacted", self.s(_truncate(result.redacted_text, 90), INK)),
            self._row(
                "triage",
                f"{self.s(str(triage.get('label')), label_rgb, bold=True)} "
                f"{self.s('conf ' + str(triage.get('confidence')), DIM)}",
            ),
            self._row("route", f"tier {self.s(str(route.get('tier')), CORAL, bold=True)} · {route.get('playbook')}"),
            self._row("gate", self.s(decision.upper().replace("_", " "), decision_rgb, bold=True)),
            self._row("audit", "written ✓" if result.audit.get("written") else self.s("not written", DIM)),
            self._row("run", self.s(f"{result.run_id} · {result.elapsed_ms:.0f} ms", DIM)),
        ]
        if result.memory_matches:
            lines += ["", *self._match_lines(list(result.memory_matches))]
        self.box(lines, title="ANALYZE")

    def _reason(self, arg: str) -> None:
        if not codex_available():
            self.box(
                [self.s("  Codex CLI not found. Install it and run `codex login`, then retry.", DIM)],
                title="CODEX REASONING",
            )
            return
        text = arg or INCIDENT
        self.write(self.s("  model proposes from an empty scratch dir; the Dual Gate decides what runs", DIM))
        with _Spinner(self.out, self.s, "Codex is thinking"):
            result = self.engine.reason(text, top_k=3, max_steps=2, timeout_s=120, write_audit=True)
        lines: list[str] = []
        if result.error:
            lines.append(f"  {self.s('codex error:', AMBER, bold=True)} {_truncate(result.error, 220)}")
            lines.append(self.s("  hint: run `codex login` once, then retry.", DIM))
            self.box(lines, title="CODEX REASONING")
            return
        for step in result.steps:
            reasoning = step.get("reasoning") or {}
            gate = step.get("gate") or {}
            execution = step.get("execution") or {}
            if lines:
                lines.append("")
            step_label = f"STEP {step.get('step')}"
            lines.append(
                f"  {self.s(step_label, CORAL, bold=True)}  proposes "
                f"{self.s(str(reasoning.get('proposed_tool')), ROSE, bold=True)} "
                f"{self.s(str(reasoning.get('proposed_args')), DIM)} "
                f"{self.s('conf ' + str(reasoning.get('confidence')), DIM)}"
            )
            lines.append(f"    {self.s('diagnosis ›', DIM)} {_truncate(reasoning.get('diagnosis', ''), 160)}")
            if gate:
                decision = str(gate.get("decision", "allow"))
                rgb = {"allow": GREEN, "require_approval": AMBER, "deny": RED}.get(decision, INK)
                lines.append(f"    {self.s('gate      ›', DIM)} {self.s(decision.upper().replace('_', ' '), rgb, bold=True)}")
            if execution:
                mark = (
                    self.s("✓ executed", GREEN, bold=True)
                    if execution.get("executed")
                    else self.s("✗ not executed", AMBER, bold=True)
                )
                detail = _truncate(execution.get("result") or execution.get("reason") or "", 140)
                lines.append(f"    {self.s('execution ›', DIM)} {mark} {self.s(detail, DIM)}")
        if result.reasoning:
            lines += ["", f"  {self.s('final diagnosis ›', DIM)} {_truncate(result.reasoning.diagnosis, 200)}"]
        model = result.reasoning.model if result.reasoning else "?"
        lines.append(self._row("loop", self.s(f"{len(result.steps)} step(s) · {result.elapsed_ms:.0f} ms · model {model}", DIM)))
        self.box(lines, title="CODEX REASONING")

    def _doctor(self) -> None:
        warm = self.engine.warmup()
        status = self.engine.status()["engines"]
        codex = codex_path()
        sie = _sie_key_present(self.engine.cfg.root)
        dim_missing = lambda text: self.s(text, DIM)  # noqa: E731
        lines = [
            self._row("fixes", self.s(f"{warm['fixes_indexed']} indexed in {warm['warmup_ms']:.0f} ms", CORAL, bold=True)),
            self._row("python", sys.version.split()[0]),
            self._row("node", shutil.which("node") or dim_missing("not found (memory core still runs in-process)")),
            self._row("uv", shutil.which("uv") or dim_missing("not found")),
            self._row("codex cli", codex or dim_missing("not installed")),
            self._row("SIE key", self.s("present ✓", GREEN, bold=True) if sie else dim_missing("not set")),
            "",
        ]
        ok = True
        for name, info in status.items():
            exists = bool(info.get("exists"))
            ok = ok and exists
            mark = self.s("✓", GREEN, bold=True) if exists else self.s("✗", RED, bold=True)
            lines.append(f"  {mark} {self.s(name.ljust(8), ROSE)} {info.get('engine', '')}")
        lines.append("")
        lines.append(
            "  " + (self.s("ALL ENGINES PRESENT", GREEN, bold=True) if ok else self.s("ENGINE MISSING", RED, bold=True))
        )
        self.box(lines, title="DOCTOR")

    def _serve(self) -> None:
        from catizen.server import serve

        self.write(self.s("  starting dashboard + API, press Ctrl+C to return to the shell", DIM))
        serve(self.cfg, host=None, port=None)


def elapsed_text(seconds: float) -> str:
    return f"{seconds * 1000:.0f} ms" if seconds < 1 else f"{seconds:.1f}s"


def run_shell(
    engine: CatizenEngine,
    cfg: CatizenConfig,
    *,
    out: IO[str] | None = None,
    input_fn: Callable[[], str] | None = None,
    interactive: bool,
    color: bool = True,
) -> int:
    """Open the CATIZEN shell. `interactive=False` prints the header and commands once."""
    stream = out if out is not None else sys.stdout
    reconfigure = getattr(stream, "reconfigure", None)
    if callable(reconfigure):
        with contextlib.suppress(OSError, ValueError):
            reconfigure(encoding="utf-8", errors="replace")
    shell = Shell(engine, cfg, out=stream, color=color, input_fn=input_fn)
    if shell.s.enabled:
        _enable_windows_vt()
    return shell.run(interactive=interactive)


__all__ = ["COMMANDS", "LOGO_LINES", "Shell", "build_completer", "resolve_command", "run_shell"]
