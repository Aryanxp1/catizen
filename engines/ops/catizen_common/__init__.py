"""Shared helpers: cluster guard and lock, run log, opaque IDs (owner: Aryan Vishwakarma)."""

from __future__ import annotations

import sys
from typing import Any

if "fcntl" not in sys.modules:
    try:
        import fcntl  # noqa: F401
    except ImportError:
        import msvcrt
        import types

        _shim = types.ModuleType("fcntl")
        _shim.LOCK_SH = 1  # type: ignore[attr-defined]
        _shim.LOCK_EX = 2  # type: ignore[attr-defined]
        _shim.LOCK_NB = 4  # type: ignore[attr-defined]
        _shim.LOCK_UN = 8  # type: ignore[attr-defined]

        def _flock(fd: Any, operation: int) -> None:
            fileno = fd.fileno() if hasattr(fd, "fileno") else int(fd)
            if operation & 8:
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

        _shim.flock = _flock  # type: ignore[attr-defined]
        sys.modules["fcntl"] = _shim
