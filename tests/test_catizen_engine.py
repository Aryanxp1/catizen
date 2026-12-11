"""Integration tests for the unified CATIZEN engine, native subsystems, and UI/API."""

from __future__ import annotations

import io
import json
import os
import socket
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from catizen import OWNER, PROJECT_NAME, VERSION, CatizenConfig, CatizenEngine
from catizen.cli import build_parser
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


class CatizenHttpHardeningTests(unittest.TestCase):
    """Malformed input must return a JSON error, never drop the connection."""

    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        cls.cfg = CatizenConfig.load(Path(cls._tmp.name))
        cls.engine = CatizenEngine(cls.cfg)
        cls.engine.warmup()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(cls.engine))
        cls.port = cls.server.server_address[1]
        cls._thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls._thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls._tmp.cleanup()

    def _request(self, method: str, path: str, payload: object | None = None) -> tuple[int, dict, dict]:
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=data,
            headers={"Content-Type": "application/json"},
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, dict(resp.headers), json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return exc.code, dict(exc.headers), json.loads(exc.read().decode("utf-8"))

    def _assert_error(self, method: str, path: str, payload: object | None, code: int) -> dict:
        status, headers, body = self._request(method, path, payload)
        self.assertEqual(status, code)
        self.assertIn("application/json", headers.get("Content-Type", ""))
        self.assertIn("error", body)
        return body

    def test_invalid_numeric_parameters_return_400(self) -> None:
        self._assert_error("GET", "/api/audit?limit=abc", None, 400)
        self._assert_error("GET", "/api/memory/search?q=x&top_k=abc", None, 400)
        self._assert_error("POST", "/api/analyze", {"text": "x", "top_k": "abc"}, 400)

    def test_invalid_container_types_return_400(self) -> None:
        self._assert_error("POST", "/api/gate", {"tool_name": "shell", "arguments": []}, 400)
        self._assert_error("POST", "/api/analyze", {"text": "x", "proposed_args": []}, 400)
        self._assert_error("POST", "/api/analyze", {"text": "x", "proposed_tool": 7}, 400)

    def test_unexpected_engine_error_returns_json_500(self) -> None:
        with mock.patch.object(self.engine, "search_memory", side_effect=RuntimeError("boom")):
            self._assert_error("GET", "/api/memory/search?q=crash", None, 500)

    def test_oversized_body_returns_413(self) -> None:
        with socket.create_connection(("127.0.0.1", self.port), timeout=10) as sock:
            sock.sendall(
                b"POST /api/analyze HTTP/1.0\r\n"
                b"Content-Type: application/json\r\n"
                b"Content-Length: 2000000\r\n\r\n"
            )
            response = b""
            while True:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                response += chunk
        self.assertIn(b"413", response)
        self.assertIn(b"request body exceeds", response)

    def test_unknown_routes_return_404_json(self) -> None:
        self._assert_error("GET", "/nope", None, 404)
        self._assert_error("POST", "/nope", {}, 404)

    def test_security_headers_and_server_banner(self) -> None:
        status, headers, body = self._request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["project"], PROJECT_NAME)
        self.assertEqual(headers.get("X-Content-Type-Options"), "nosniff")
        self.assertEqual(headers.get("X-Frame-Options"), "SAMEORIGIN")
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        self.assertEqual(headers.get("Server"), "CATIZEN")

    def test_subscribe_validation_rejects_bad_input(self) -> None:
        self._assert_error("POST", "/api/subscribe", {"email": "not-an-email"}, 400)
        self._assert_error(
            "POST",
            "/api/subscribe",
            {"email": "valid@example.com", "name": "x" * 121},
            400,
        )

    def test_showcase_memory_metrics_are_derived_from_artifact(self) -> None:
        status, _, body = self._request("GET", "/api/showcase")
        self.assertEqual(status, 200)
        artifact = json.loads(
            (self.cfg.memory_root / "fixtures" / "evaluation" / "savings" / "codex-upgraded-results.json").read_text(
                encoding="utf-8"
            )
        )
        by_arm = artifact["aggregate"]["byArm"]
        wall = round(
            (by_arm["A"]["wallMs"]["mean"] - by_arm["B"]["wallMs"]["mean"])
            / by_arm["A"]["wallMs"]["mean"]
            * 100,
            1,
        )
        tokens = round(
            (by_arm["A"]["totalTokens"]["mean"] - by_arm["B"]["totalTokens"]["mean"])
            / by_arm["A"]["totalTokens"]["mean"]
            * 100,
            1,
        )
        self.assertEqual(body["measured"]["memory_wall_savings_pct"], wall)
        self.assertEqual(body["measured"]["memory_token_savings_pct"], tokens)
        self.assertEqual(body["measured"]["memory_cases"], artifact["meta"]["caseCount"])


class CatizenCliTests(unittest.TestCase):
    def test_version_flag(self) -> None:
        with (
            self.assertRaises(SystemExit) as ctx,
            mock.patch("sys.stdout", new_callable=io.StringIO) as out,
        ):
            build_parser().parse_args(["--version"])
        self.assertEqual(ctx.exception.code, 0)
        self.assertIn(f"catizen {VERSION}", out.getvalue())


if __name__ == "__main__":
    unittest.main()
