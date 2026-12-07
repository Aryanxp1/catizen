"""Which cluster and identity `kubectl logs` uses (requests.md row "Cluster slots")."""

from __future__ import annotations

import subprocess

import pytest

from evidence import logs

PTR = {
    "namespace": "boutique",
    "pod": "cartservice-abc",
    "container": "server",
    "since": "2026-12-01T00:00:00Z",
}


@pytest.fixture
def captured(monkeypatch):
    calls: list[list[str]] = []

    def fake_run(cmd, **_kw):
        calls.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="line one\n", stderr="")

    monkeypatch.setattr(logs.subprocess, "run", fake_run)
    return calls


def test_reader_kubeconfig_uses_its_own_context(monkeypatch, tmp_path, captured):
    reader = tmp_path / "reader.kubeconfig"
    reader.write_text("apiVersion: v1\n", encoding="utf-8")
    monkeypatch.setenv("CATIZEN_OPS_READER_KUBECONFIG", str(reader))
    monkeypatch.setenv("CATIZEN_OPS_CLUSTER", "catizen_ops-2")

    assert logs._kubectl(PTR) == "line one\n"
    cmd = captured[0]
    assert cmd[cmd.index("--kubeconfig") + 1] == str(reader)
    assert "--context" not in cmd  # the reader file has no kind-* context


def test_without_reader_kubeconfig_pins_the_slot_context(monkeypatch, tmp_path, captured):
    monkeypatch.setenv("CATIZEN_OPS_READER_KUBECONFIG", str(tmp_path / "missing"))
    monkeypatch.setenv("CATIZEN_OPS_CLUSTER", "catizen_ops-2")

    logs._kubectl(PTR)
    cmd = captured[0]
    assert cmd[cmd.index("--context") + 1] == "kind-catizen-2"
    assert "--kubeconfig" not in cmd


def test_default_slot_is_kind_catizen_ops(monkeypatch, tmp_path, captured):
    monkeypatch.setenv("CATIZEN_OPS_READER_KUBECONFIG", str(tmp_path / "missing"))
    monkeypatch.delenv("CATIZEN_OPS_CLUSTER", raising=False)

    logs._kubectl(PTR)
    cmd = captured[0]
    assert cmd[cmd.index("--context") + 1] == "kind-catizen"


def test_bad_slot_name_reads_nothing(monkeypatch, tmp_path, captured):
    monkeypatch.setenv("CATIZEN_OPS_READER_KUBECONFIG", str(tmp_path / "missing"))
    monkeypatch.setenv("CATIZEN_OPS_CLUSTER", "prod")

    assert logs._kubectl(PTR) is None
    assert captured == []  # kubectl never ran
