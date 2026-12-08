"""Shared pytest fixtures for mcp_read and incident tests (imported by both conftests)."""

import pytest
from fakes import make_backends, make_git_repo

ENV_TO_CLEAR = (
    "RUN_ID",
    "INCIDENT_ID",
    "CATIZEN_OPS_RUNLOG",
    "CATIZEN_OPS_MANIFESTS_REF",
    "CATIZEN_OPS_READ_MAX_CHARS",
    "INCIDENT_SUBSCRIBERS",
    "INCIDENT_WEBHOOK_TOKEN",
    "CATIZEN_OPS_TIER",
)


@pytest.fixture(autouse=True)
def isolated_runs(tmp_path, monkeypatch):
    """Every test writes run folders and run-log lines under its own tmp dir."""
    runs = tmp_path / "runs"
    monkeypatch.setenv("CATIZEN_OPS_RUNS_DIR", str(runs))
    for var in ENV_TO_CLEAR:
        monkeypatch.delenv(var, raising=False)
    return runs


@pytest.fixture
def git_repo(tmp_path):
    return make_git_repo(tmp_path / "repo")


@pytest.fixture
def backends(git_repo):
    return make_backends(git_repo)
