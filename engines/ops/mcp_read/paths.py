"""Repository paths used by mcp_read and incident (overridable for tests)."""

import os
from pathlib import Path

REPO_ROOT = Path(os.environ.get("CATIZEN_OPS_REPO_ROOT", Path(__file__).resolve().parents[1]))
CONTRACTS_DIR = Path(__file__).resolve().parents[1] / "contracts"


def runs_dir() -> Path:
    """Where run folders live (``runs/``; ``CATIZEN_OPS_RUNS_DIR`` overrides, e.g. in tests)."""
    return Path(os.environ.get("CATIZEN_OPS_RUNS_DIR", REPO_ROOT / "runs"))
