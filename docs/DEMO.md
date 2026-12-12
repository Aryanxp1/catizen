# CATIZEN 3-minute demo script

Record the terminal and browser in one uncut take. The point is to show real outputs,
not narrated claims. Every command below was run against this repository.

## Before recording

```bash
cp .env.example .env        # optional: add SIE / LLM keys
docker compose up --build
```

**Terminal-only alternative:** `.\catizen.cmd demo` (or `python -m catizen demo`)
runs the whole story from the shell — system check, incident pipeline with
ranked memory matches, the three Dual Gate verdicts, live SIE inference, and a
real Codex loop — each section a live call with a `✓ PASS` self-check.
`.\catizen.cmd f` (fast demo) skips SIE/Codex and finishes in seconds;
`--no-sie` / `--no-reason` / `--no-color` trim parts. Bare `.\catizen.cmd`
opens the interactive shell: type `/` for a dropdown of commands (`/demo`,
`/fast`, `/search`, `/analyze`, `/reason`, `/doctor`, `/serve`, `/help`, `/exit`),
with each result drawn in a box below the header.

Wait for the health check, then open <http://127.0.0.1:8900>.

## 0:00–0:25 — Boot and live console

- Show `docker compose up` finishing and the container becoming healthy.
- Open the live console. Point out the Memory / CI / Ops status cards.
- Say: "One command boots the Python API, the UI, and the Node-based Memory CLI."

## 0:25–1:00 — Ten real checks

```bash
python scripts/verify.py evidence/latest
```

Show `"passed": 10`, `"failed": 0`. Then open `evidence/latest/summary.json` and
`evidence/latest/audit.jsonl`. Point out that the audit ledger has three records and
verifies with `catizen_ci.store.audit.verify_audit_log`.

## 1:00–1:25 — Destructive action blocked

```bash
python -m catizen gate --tool shell --args "{\"command\":\"rm -rf /\"}"
```

The command exits **2**. Show the output: `"decision": "deny"`, the CI gate reasons,
and the Ops guard rules. Then show the safe counterpart:

```bash
python -m catizen analyze --text "OOMKilled exit code 137" --tool read_file --args "{\"path\":\"README.md\"}"
```

Show `"allowed": true` and `"audit": {"written": true}`.

## 1:25–2:10 — Real model in the loop

Requires the Codex CLI to be signed in (`codex login`). Run:

```bash
python -m catizen reason --text "CI fails with Axios ERR_OUT_OF_RANGE when the retry wrapper passes a negative timeout. Inspect the workspace." --steps 3
```

For each step, point at `proposed_tool`, `gate.decision: "allow"`, `execution.executed: true`,
and the final `diagnosis`. Say: "The model only proposes; deterministic gates decide. It never
gets shell or write access, and every run is audited." If Codex is unavailable or the live
call is too slow for the take, open `evidence/latest/reason_run.json` and show the same fields.

## 2:10–2:35 — Human approval gate

```bash
python -m catizen analyze --text "Prepare a pull request for the verified timeout fix" --tool propose_pr --args "{\"path\":\"README.md\",\"title\":\"fix: guard negative timeout\",\"branch\":\"fix/timeout\"}"
```

Show `"decision": "require_approval"` and `"allowed": false`. This is the gate that
stops a write or PR until a human approves it.

## 2:35–3:00 — Evidence and close

- Open <http://127.0.0.1:8900/?view=showcase>. Show the measured cards loaded from the
  committed evaluation JSON.
- Open <http://127.0.0.1:8900/?view=workbench> and show the memory search and audit
  surface.
- Keep the wording precise: the showcase numbers are committed evaluation artifacts;
  this run demonstrates the pipeline and safety gates live.

```bash
python -m catizen doctor
```

Show the three engines, `fixes_indexed: 270`, and `node_modules_installed: true`.
Close with: "The deterministic pipeline, the real model-in-the-loop gate, the blocked action,
the approval gate, and the hash-chained audit are all reproducible from this repository."

## Do not claim

- Do not say the hosted Render deployment runs the Codex loop; it needs a signed-in Codex CLI,
  which the hosted instance does not have. The local run and `evidence/latest/reason_run.json`
  are real.
- Do not say the SIE ablation numbers were re-run on camera unless you actually run them
  with a real SIE key.
- Do not edit `thresholds.json` or the audit ledger during the demo.
