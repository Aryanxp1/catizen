# Catizen MCP

## Quickstart (browser sign-in, no API keys needed)

Install the CLI globally, sign in through your browser (just like `gh auth login`), and add Catizen MCP to your repo:

```sh
npm install -g catizen
catizen auth login
catizen init --mcp --hooks --repo /path/to/project
catizen doctor --mcp --repo /path/to/project
```

- During `catizen auth login`, your browser opens so you can sign in (or sign up as **Personal** or **Team**) and pick which organization to connect.
- **Personal organizations** have community sharing **ON** by default (anonymized fixes with secrets/PII stripped are contributed to the public library; you can turn it off anytime in Account settings).
- **Team organizations** have community sharing **OFF** by default (all saved fixes remain private to your organization).
- Credentials are stored locally at `~/.config/catizen/auth.json` (`0600`), so no manual API keys, shell exports, or local Docker/SIE setup are required. Use `catizen auth status` or `catizen auth logout` anytime.

From a checkout, package and install the local tarball instead:

```sh
npm run pack:cli
npm install -g ./dist/catizen-0.2.0.tgz
```

Setup registers the installed `catizen mcp --lean` command and adds project debugging guidance for Claude Code, Codex, and Cursor. The lean profile exposes only `search_fixes`, `save_fix`, and `check_protected_changes`, and returns each result once as text. Run `catizen mcp` without `--lean` for the full tool set with structured results, or set `CATIZEN_MCP_ALL_TOOLS=1` to add the other tools to the lean profile. Entries written by earlier versions as `catizen mcp` are upgraded by `init --mcp`. Use `--client claude`, `--client codex`, or `--client cursor` to configure one client. Reload the project, trust its configuration in your client, and make sure the client can find the executable on its `PATH`.

Add `--hooks` with `--client claude` or the default `all` to also add optional Claude Code hooks to `.claude/settings.json`. A `PostToolUse` hook for `Bash` nudges the agent to call `search_fixes` after a test or check command, and to report or save a fix after it passes. A `UserPromptSubmit` hook nudges the same behavior when a prompt describes a bug or failure. The hooks only add context and never block a command. Existing settings and hooks are preserved. If an Catizen hook with different settings already exists, init reports a conflict and leaves the file unchanged.

```sh
catizen init --mcp --client claude --hooks --repo /path/to/project
catizen doctor --mcp --repo /path/to/project [--json]
```

`doctor --mcp` checks the agent files in the repository, the fix database, SIE reachability, and team sync. Each check reports `ok`, `warn`, or `fail`. The command exits 1 only when a check fails. A missing fix database is reported as not initialized. SIE and API probes time out after 2 seconds, and credentials are never printed.

Set `SIE_BASE_URL` and `SIE_EMBED_MODEL` in your client's environment. For example, use `http://127.0.0.1:18080` and `sentence-transformers/all-MiniLM-L6-v2` with a local SIE deployment. Supply `SIE_API_KEY` through the environment if your provider requires it.

| Setting | Purpose |
| --- | --- |
| `CATIZEN_FIX_DB` | Base SQLite path. Defaults to `~/.catizen/fixes.sqlite3`. |
| `CATIZEN_MIN_SIMILARITY` | Dense cosine cutoff, from 0 to 1. Defaults to 0.50, based on a small MiniLM pilot. |
| `SIE_RERANK_MODEL` | Optional SIE cross-encoder for reranking the hybrid shortlist. |
| `CATIZEN_MIN_RERANK_SCORE` | Minimum raw reranker score. Defaults to 0.5. Tune it for your model's score scale. |

Search combines SQLite full-text and SIE dense ranking. It embeds only the query after document vectors are cached for the configured model. A change of provider or model repopulates the cache on demand. Ranking sends summaries of symptoms, context, and root causes to SIE.
Search and duplicate detection exclude clear conflicts between repeated asynchronous work and an obsolete completion writing after invalidation. Describe the observed failure in `symptom` and put supporting details in `context`. The guard applies when both summaries identify a failure mechanism.

- `search_fixes` returns up to three candidates, `NO_MATCH`, or `SEARCH_UNAVAILABLE`. Compare symptoms and root causes and verify the fix in your repository.
- `save_fix` accepts the title, symptom, context, optional root cause, resolution, and a passing check. Exact retries return the same ID. A near duplicate returns `SIMILAR_EXISTS`. Background refresh fixes with the same scoped in-flight tracking and cleanup are also detected across projects. This check reads resolution text locally. Recognized safeguards such as deadlines, cancellation, and invalidation keep distinct resolutions separate even if embeddings are similar. Supply `supersedesId` to bypass comparison with a specific older fix. Retire the older fix separately if it is obsolete. During an inference outage, the fix is saved with `semanticDedupe: "UNAVAILABLE"`.
- `report_fix_outcome` records `helped` or `failed` after a local check. A retry can reuse the same `outcomeId` UUID. Feedback informs ranking and remains agent-reported.
- `list_fixes` lists recent records, with optional retired entries. Use `retire_fix` with an ID and reason to remove an outdated fix from recommendations.

Keep summaries reusable and omit secrets, raw logs, file paths, and unrelated work.

### Optional team sync

Enable `CATIZEN_FIX_SYNC=1` on the API with migration `006_fix_sync.sql` applied and the writable API database role. The API uses the existing token table. Provision a token for a team member with `fixes:read` and `fixes:write` scopes, and keep the token in the client's environment.

Set `CATIZEN_API_URL` to the server origin and `CATIZEN_API_TOKEN` to that token. The client pushes queued changes and pulls team changes when it searches, lists, or records a fix. The authenticated feed carries fix summaries, feedback, and retirement events. SQLite handles retrieval and keeps a durable queue during an outage. Each API origin and token uses a separate SQLite file to isolate cached team records. Existing local-only libraries are separate. If you rotate a token, flush pending changes with the old token first if it is still valid.

The API requires HTTPS outside loopback. It stores summaries as org-scoped PostgreSQL events. Vectors remain in each client's model-specific cache.

When the API permanently rejects an event, the client archives it locally and continues sending the queue. `list_fixes` and `search_fixes` show the rejection count and up to ten recent event IDs and error codes. `sync` reports `REJECTED` once the queue catches up, or `PENDING` while retryable work remains. Rejected feedback is removed from local counts and can be resubmitted with a fresh UUID. Locally saved or retired records retain their local state. Authorization failures, rate limits, and temporary server errors leave events queued for retry.

### Testing fix memory

Run the MCP regression suite and the API integration test in a development checkout with Docker available.

```sh
node --test 'packages/mcp/test/*.test.ts'
node --test apps/api/test/fix-sync.test.ts
```

The API test starts disposable Postgres, applies the production migrations, and runs two clients on a shared team plus a client in a separate team. Set `CATIZEN_TEST_MCP_BIN` to an installed CLI executable to test the package, and set `CATIZEN_TEST_SIE_URL` to a local SIE instance to include live retrieval.

## Optional regression checks

The same server can discover regression manifests and replay approved checks. It also runs directly from a configured workspace with `node packages/mcp/src/server.ts`.

| Environment variable | Purpose |
| --- | --- |
| `CATIZEN_MCP_MANIFESTS` | JSON array of absolute local manifest paths available for discovery and inspection |
| `CATIZEN_MCP_REPO` | Local repository for the approved check |
| `CATIZEN_MCP_REVISION` | Exact Git commit for the approved check |
| `CATIZEN_MCP_LOCK` | Trusted [check lock](../../docs/CHECKS.md) containing reviewed runtime artifacts |

Discovery uses local lexical matching and asks for applicability review. The server offers inspection, execution of the preconfigured lock, and the latest redacted evidence. The client supplies the task and catalog digest. It cannot select a repository path, revision, lock, or adapter to execute.

Start with the [queued-abort vaccine](../../fixtures/cases/p-queue-241-queued-abort/vaccine.json) in the catalog. Ask the client to look up checks for already-aborted queued work and inspect the highest-ranked result. To run approved checks, configure the other three variables and supply the pinned image referenced by the lock.
