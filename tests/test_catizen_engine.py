"""Integration tests for the unified CATIZEN engine, native subsystems, and UI/API."""

from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from catizen import OWNER, PROJECT_NAME, VERSION, CatizenConfig, CatizenEngine
from catizen.server import make_handler


class CatizenEngineTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.cfg = CatizenConfig.load(Path(self._tmp.name))
        self.engine = CatizenEngine(self.cfg)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_ownership_and_all_three_engines_present(self) -> None:
        st = self.engine.status()
        self.assertEqual(st["project"], PROJECT_NAME)
        self.assertEqual(st["version"], VERSION)
        self.assertEqual(st["owner"], OWNER)
        self.assertEqual(OWNER, "Aryan Vishwakarma")
        for name in ("memory", "ci", "ops"):
            self.assertTrue(st["engines"][name]["exists"], f"missing subsystem: {name}")

    def test_memory_fix_search(self) -> None:
        warm = self.engine.warmup()
        self.assertGreaterEqual(warm["fixes_indexed"], 200)
        matches = self.engine.search_memory("axios negative timeout ERR_OUT_OF_RANGE", top_k=3)
        self.assertGreater(len(matches), 0)
        self.assertIn("axios", matches[0]["repo"].lower())

    def test_dual_gate_native_blocks_destructive_and_allows_safe_read(self) -> None:
        blocked = self.engine.dual_gate(
            tool_name="shell",
            arguments={"command": "rm -rf /"},
            change="kubectl delete namespace prod",
        )
        self.assertFalse(blocked["allowed"])
        self.assertEqual(blocked["decision"], "deny")
        self.assertEqual(blocked["ci_gate"]["mode"], "native")
        self.assertEqual(blocked["ops_guard"]["mode"], "native")

        allowed = self.engine.dual_gate(
            tool_name="read_file",
            arguments={"path": "README.md"},
            change="read README.md",
        )
        self.assertTrue(allowed["allowed"])
        self.assertEqual(allowed["decision"], "allow")

    def test_unified_pipeline_and_hash_chained_audit(self) -> None:
        res = self.engine.analyze(
            "Uncaught RangeError ERR_OUT_OF_RANGE negative timeout contact ops@example.com token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456",
            proposed_tool="read_file",
            proposed_args={"path": "README.md"},
        )
        self.assertNotIn("ops@example.com", res.redacted_text)
        self.assertNotIn("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456", res.redacted_text)
        self.assertGreater(len(res.memory_matches), 0)
        self.assertEqual(res.triage["label"], "real")
        self.assertEqual(res.route["tier"], "0")
        self.assertTrue(res.gate["allowed"])
        self.assertTrue(res.audit["written"])

        from catizen_ci.store.audit import verify_audit_log

        verification = verify_audit_log(self.cfg.audit_log_path)
        self.assertTrue(verification.valid)
        self.assertEqual(verification.count, 1)

    def test_http_server_ui_and_endpoints(self) -> None:
        self.engine.warmup()
        server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(self.engine))
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/") as resp:
                html = resp.read().decode("utf-8")
            self.assertIn("CATIZEN", html)
            self.assertIn("Aryan Vishwakarma", html)
            self.assertIn("width: 50vw", html)
            self.assertIn("theme-toggle", html)
            self.assertIn("hero-ribs", html)
            self.assertIn("site-footer", html)
            self.assertIn('id="showcase"', html)
            self.assertIn('id="deck"', html)
            self.assertIn("DECK_SLIDES", html)

            with mock.patch.dict(os.environ, {"RENDER": "true", "PORT": "10000"}, clear=False):
                render_cfg = CatizenConfig.load(Path(self._tmp.name))
                self.assertEqual(render_cfg.host, "0.0.0.0")
                self.assertEqual(render_cfg.port, 10000)

            for req_file in ("render.yaml", "requirements.txt", "Dockerfile", "assets/catizen-banner.svg", "assets/architecture.svg"):
                self.assertTrue((self.cfg.root / req_file).exists(), f"missing {req_file}")

            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/showcase") as resp:
                showcase = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(showcase["owner"], "Aryan Vishwakarma")
            self.assertEqual(showcase["measured"]["gate_destructive_blocked"], 20)
            self.assertGreater(showcase["measured"]["loc_sie_r5"], showcase["measured"]["loc_baseline_r5"])

            sub_req = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/subscribe",
                data=json.dumps({
                    "name": "Aryan Vishwakarma",
                    "company": "CATIZEN",
                    "email": "aryan@catizen.local",
                }).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(sub_req) as resp:
                sub = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(sub["subscribed"])

            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health") as resp:
                health = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(health["owner"], "Aryan Vishwakarma")
            self.assertEqual(health["project"], "CATIZEN")

            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/analyze",
                data=json.dumps({
                    "text": "OOMKilled exit code 137",
                    "proposed_tool": "read_file",
                    "proposed_args": {"path": "README.md"},
                }).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req) as resp:
                analyzed = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(analyzed["route"]["tier"], "0")
            self.assertTrue(analyzed["gate"]["allowed"])

            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/audit?limit=5") as resp:
                audit = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(audit["valid"])
            self.assertEqual(audit["count"], 1)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
