"""Configuration and subsystem path wiring for CATIZEN."""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

PROJECT_NAME = "CATIZEN"
VERSION = "1.0.0"
OWNER = "Aryan Vishwakarma"

CATIZEN_ROOT = Path(__file__).resolve().parents[1]
ENGINES_ROOT = CATIZEN_ROOT / "engines"
MEMORY_ROOT = ENGINES_ROOT / "memory"
CI_ROOT = ENGINES_ROOT / "ci"
OPS_ROOT = ENGINES_ROOT / "ops"


def _ensure_windows_fcntl_shim() -> None:
    """Provide a POSIX-compatible fcntl.flock shim on Windows for subsystem file locks."""
    if "fcntl" in sys.modules:
        return
    try:
        import fcntl  # noqa: F401
    except ImportError:
        import msvcrt
        import types

        shim = types.ModuleType("fcntl")
        shim.LOCK_SH = 1  # type: ignore[attr-defined]
        shim.LOCK_EX = 2  # type: ignore[attr-defined]
        shim.LOCK_NB = 4  # type: ignore[attr-defined]
        shim.LOCK_UN = 8  # type: ignore[attr-defined]

        def flock(fd: Any, operation: int) -> None:
            fileno = fd.fileno() if hasattr(fd, "fileno") else int(fd)
            if operation & 8:  # LOCK_UN
                try:
                    msvcrt.locking(fileno, msvcrt.LK_UNLCK, 1)
                except OSError:
                    pass
                return
            mode = msvcrt.LK_NBLCK if (operation & 4) else msvcrt.LK_LOCK
            try:
                msvcrt.locking(fileno, mode, 1)
            except OSError as exc:
                if operation & 4:
                    raise BlockingIOError(str(exc)) from exc

        shim.flock = flock  # type: ignore[attr-defined]
        sys.modules["fcntl"] = shim


def ensure_engine_paths() -> dict[str, Path]:
    """Prepend CATIZEN subsystem source roots to sys.path for direct in-process execution."""
    _ensure_windows_fcntl_shim()
    ci_src = CI_ROOT / "src"
    for path in (ci_src, OPS_ROOT, CATIZEN_ROOT):
        p_str = str(path)
        if path.exists() and p_str not in sys.path:
            sys.path.insert(0, p_str)
    return {
        "catizen": CATIZEN_ROOT,
        "memory": MEMORY_ROOT,
        "ci": CI_ROOT,
        "ops": OPS_ROOT,
    }


@dataclass(frozen=True)
class CatizenConfig:
    """Resolved runtime configuration for the unified CATIZEN engine."""

    root: Path = CATIZEN_ROOT
    memory_root: Path = MEMORY_ROOT
    ci_root: Path = CI_ROOT
    ops_root: Path = OPS_ROOT
    data_dir: Path = CATIZEN_ROOT / ".catizen"
    audit_log_path: Path = CATIZEN_ROOT / ".catizen" / "audit.jsonl"
    runlog_path: Path = CATIZEN_ROOT / ".catizen" / "runlog.jsonl"
    community_fixes_path: Path = MEMORY_ROOT / "data" / "community-fixes.json"
    ci_policy_path: Path = CI_ROOT / "policy.yaml"
    ops_config_path: Path = OPS_ROOT / "agent" / "config.yaml"
    host: str = "0.0.0.0" if (os.environ.get("RENDER") or os.environ.get("PORT")) else "127.0.0.1"
    port: int = int(os.environ.get("PORT", "8900"))

    @classmethod
    def load(cls, workspace: Path | None = None) -> CatizenConfig:
        base = workspace.resolve() if workspace is not None else CATIZEN_ROOT
        data_dir = base / ".catizen"
        default_host = os.environ.get("HOST") or (
            "0.0.0.0" if (os.environ.get("RENDER") or os.environ.get("PORT")) else "127.0.0.1"
        )
        default_port = int(os.environ.get("PORT", "8900"))
        return cls(
            root=CATIZEN_ROOT,
            data_dir=data_dir,
            audit_log_path=data_dir / "audit.jsonl",
            runlog_path=data_dir / "runlog.jsonl",
            host=default_host,
            port=default_port,
        )
