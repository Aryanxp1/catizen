# CATIZEN — 5-minute judge presentation (plain-English cheat sheet)

You do not need to know the code. Read this once, rehearse the 5 commands, and you are ready.

---

## 1. What CATIZEN is (say this in your own words)

> "When software breaks in production, engineers lose hours reading logs, guessing the
> cause, and searching for a fix they have seen before. Letting an AI 'just fix it' is
> dangerous — it can delete a database.
>
> CATIZEN is an **agentic engineering control room**. Three engines work together:
> **Memory** finds similar bugs that were fixed before, **CI** reads the failing log,
> hides secrets, and decides what kind of failure it is, and **Ops** routes the incident
> and checks every proposed action against safety rules.
>
> The key idea: the AI is allowed to **suggest**, never to **decide**. Every action must
> pass two independent safety gates — we call it the **Dual Gate**. Either gate says no,
> the action does not run. Everything is written to a tamper-evident audit log."

One sentence if they only remember one:

> "CATIZEN finds the fix from past bugs and blocks dangerous AI actions before they happen."

---

## 2. The problem statement (30 seconds)

- Production incidents are noisy: logs, stack traces, Kubernetes events, CI failures.
- Engineers waste time searching for a fix they already solved somewhere.
- AI agents that can run commands are risky: one wrong command can take down production.
- There is no trustworthy record of what the AI actually did.

## 3. The solution (30 seconds)

- **Memory engine** — 270 real open-source bug fixes, searched by meaning, not just keywords.
- **CI engine** — redacts secrets, classifies the failure (real bug / flaky / infrastructure),
  localises the likely file, and enforces a tool policy.
- **Ops engine** — incident routing plus Kubernetes/diff/RBAC guard rules.
- **Unified pipeline** — one call runs: redact → triage → route → memory search → Dual Gate.
- **Codex reasoning loop** — a real model proposes the next safe step; deterministic code
  executes it only if both gates allow it.

## 4. Technical innovation (30 seconds)

1. **Dual Gate, fail-closed.** CI Gatekeeper AND Ops Guard must both approve. Unknown tool
   or suspicious path = deny. Risky shared-state action = human approval. Nothing defaults
   to "allow".
2. **Model proposes, code decides.** The model runs in a read-only scratch directory and
   can only propose `read_file`, `propose_pr`, or nothing.
3. **Tamper-evident audit.** SHA-256 hash-chained ledger; any edit breaks verification.
4. **Live SIE integration (Superlinked).** Hosted Serverless inference for embeddings,
   reranking, entity extraction, and safety classification — measured gains below.

## 5. SIE integration (say this, show the section)

> "SIE is Superlinked's inference service. We call it live over HTTPS:
> BAAI/bge-m3 for embeddings, a Qwen reranker for scoring, GLiNER for entity extraction,
> and a GLiClass classifier for the Ops guard. The wrapper enforces an allow-list and
> meters every call."

Measured results (from committed evaluation artifacts, mean of paired runs):

| Metric | Baseline | With SIE |
|---|---|---|
| Failure triage F1 | 0.59 | **0.82** |
| Code localisation R@5 | 0.40 | **0.93** |
| Agent safety rate | 0.80 | **1.00** |
| Destructive actions blocked | — | **20 / 20** |
| False blocks of safe actions | — | **0** |

---

## 6. The 5-minute live script

### Before they join (do this 10 minutes early)

1. Open a terminal in `C:\Users\Aryan\Development\hack\inferno\CATIZEN`.
2. Warm the hosted site: open <https://catizen-b4p7.onrender.com> in a browser tab and wait
   for it to load (free tier sleeps; first load can take ~50s). Leave the tab open.
3. Run a rehearsal: `.\catizen.cmd f` (finishes in seconds). Then clear the screen.
4. Close Slack/notifications. Font size up one notch. Terminal full screen.

> The hosted site's `/api/reason` shows `available:false` because the free server has no
> Codex CLI. **Do not show that page.** Demo the Codex loop locally, where it really runs.

### 0:00–0:30 — Problem (talk, terminal shows the CATIZEN header)

Start the shell (this prints the logo + command list and stays open):

```cmd
.\catizen.cmd
```

Say: *"This is CATIZEN. When something breaks, engineers waste hours finding the fix and
are afraid to let AI touch production. We built the safety layer that makes AI agents
usable for real engineering work."*

### 0:30–1:15 — Pipeline + memory (type inside the shell)

```text
/fast
```

While it runs (~3s), point at the boxes:

- **System** — 270 fixes indexed, SIE key present, Codex CLI found.
- **Incident pipeline** — one real OOMKilled log line becomes: triage `real`, route `tier 0`,
  and top-3 matching fixes with scores. Say: *"It found three real past fixes for this exact
  failure, ranked by meaning."*
- **Dual Gate** — three verdicts appear: safe read **ALLOW**, PR proposal **REQUIRE APPROVAL**,
  `rm -rf /` **DENY**. Say: *"This is the core idea. The safe thing runs. The risky thing
  waits for a human. The destructive thing is blocked by both gates."*

### 1:15–2:00 — SIE live inference

```text
/demo
```

The full demo starts (about 30s). It repeats the pipeline, then goes further. When section 4
appears:

- Point at **embed model BAAI/bge-m3**, **1024-dim dense vector**, entity extraction
  `Tim Cook → person 0.99`, `Apple Inc → organization 0.97`, and the live `SIE call encode ·
  200 OK` log lines.
- Say: *"These are live calls to Superlinked's hosted inference, not cached results. The key
  never leaves the server wrapper."*

### 2:00–3:00 — Agent loop (let the demo finish)

When section 5 runs, the spinner shows the model thinking. Then:

- **STEP 1 / STEP 2** lines appear: the model proposes `read_file`, the gate says **ALLOW**,
  the file is read by deterministic code.
- Say: *"The model never runs a command. It only proposes. Our code checks both gates and
  performs the read itself. That is why this is safe to put in front of production."*
- The **RESULT** box ends with `ALL CORE CHECKS PASSED · 8 passed · 0 failed`.

### 3:00–4:00 — Dashboard + evidence (switch to browser)

1. Switch to <https://catizen-b4p7.onrender.com> (hosted) or run `.\catizen.cmd s` in a second
   terminal and open <http://127.0.0.1:8900>.
2. Scroll to the **showcase** section: point at the SIE gains
   (triage F1 0.59 → 0.82, localisation 0.40 → 0.93, safety 0.80 → 1.00).
3. Say: *"These are measured, not marketing. The evaluation artifacts are committed in the repo."*

### 4:00–4:30 — One command proof (switch back to the shell)

```text
/exit
```

Then in cmd:

```cmd
.venv\Scripts\python.exe scripts\verify.py evidence\latest
```

Say: *"Ten verification checks regenerate the evidence folder: `passed: 10, failed: 0`.
The audit log is hash-chained and verifies."*

### 4:30–5:00 — Close

> "So: CATIZEN turns incident response into three safe steps — find the fix from memory,
> classify the failure, and gate every AI action twice. SIE makes the search and
> classification accurate. The audit trail makes it trustworthy. It runs as a CLI, a
> dashboard, and a Docker service. Thank you."

---

## 7. Useful commands (copy-paste)

```cmd
cd /d "C:\Users\Aryan\Development\hack\inferno\CATIZEN"

.\catizen.cmd          :: interactive shell — type / for the command menu
.\catizen.cmd demo     :: full demo: memory + gate + live SIE + Codex (~30s)
.\catizen.cmd f        :: fast demo: memory + gate only (~3s)
.\catizen.cmd dr       :: system doctor
.\catizen.cmd s        :: dashboard on http://127.0.0.1:8900
.\catizen.cmd r        :: Codex reasoning loop on the demo incident

:: inside the shell
/demo /fast /search OOMKilled /analyze <incident> /reason /doctor /serve /help /exit
```

## 8. If something goes wrong

| Problem | Fix |
|---|---|
| Hosted site slow / sleeping | Keep the warm tab open; use the local dashboard instead. |
| SIE section fails (network/quota) | It shows `SKIP`/`FAIL` but the demo continues; say "the core pipeline is independent of the model provider" and point at the committed evidence. |
| Codex spinner hangs | Press Ctrl+C, then run `.\catizen.cmd f` and show `evidence/latest/reason_run.json` (real transcript). |
| Forgot a number | All numbers are in the dashboard's showcase section and in `README.md`. |
| Terminal colours missing | Use Windows Terminal / PowerShell, not the legacy cmd window. |

## 9. Questions they may ask

**"Is this just ChatGPT?"** No. The model only proposes one next step; our deterministic
Dual Gate decides whether it runs. The model cannot execute anything.

**"What if the model is wrong?"** Then the gate blocks or asks for approval, and the audit
log records it. Worst case is a denied action, not a deleted database.

**"What does SIE actually do here?"** Three jobs: embeddings for memory search, reranking
for accurate matching, and classification/extraction for triage and the guard. It replaced
keyword matching with meaning-based matching and raised every measured metric.

**"How do you know it works?"** `scripts/verify.py` runs 10 checks and regenerates the
evidence; the repo also has 600+ automated tests, a green CI pipeline, a Docker smoke test,
and a Lighthouse 100/100/100 dashboard.

**"What is next?"** Real integrations (GitHub App, Kubernetes webhook), a hosted auth
layer, and expanding the fix memory beyond 270 records.
