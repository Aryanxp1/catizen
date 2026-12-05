# Catizen worker

Claims jobs for one organization from the PostgreSQL lease queue (`claim_job` / `settle_job` in
`infra/db/001_initial.sql`), dispatches them through an explicit allowlist, and settles them with the lease token.

```sh
DATABASE_URL=postgres://… CATIZEN_ORG_ID=<uuid> WORKER_ID=<uuid> \
WORKER_REPO_ROOTS=/srv/repos WORKER_LOCK_ROOTS=/srv/policy \
node apps/worker/src/worker.ts
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | required | PostgreSQL URL; never logged |
| `CATIZEN_ORG_ID`, `WORKER_ID` | required | UUIDs |
| `LEASE_SECONDS` | 60 (1–600) | Lease length. There is no renewal, so handlers must finish within it |
| `POLL_MS` | 1000 | Idle poll interval |
| `MAX_CONCURRENCY` | 4 (1–32) | Jobs run at once |
| `WORKER_PORT` | 4300 | Loopback `/healthz` and `/metrics` (claimed, succeeded, failed, retried, lost_lease) |
| `WORKER_REPO_ROOTS`, `WORKER_LOCK_ROOTS` | empty | Colon-separated absolute directories that `check` jobs may read |

The only job kind is `check` (`{repoPath, revision, lockPath, base?}`), which runs `checkRepository`. Paths are
resolved through symlinks and must lie inside an approved root, because the lock decides which reviewed adapters run
and job payloads arrive through the API. With no roots configured every check is denied (`PATH_NOT_ALLOWED`).
Invalid payloads and unknown kinds fail terminally. A thrown handler error is requeued until `max_attempts`.
Outcomes carry only revisions, exit codes, statuses and digests. SIGTERM stops claiming and waits, within a bounded
time, for in-flight jobs to finish.

```sh
node --test apps/worker/test/*.test.ts   # needs Docker; starts a pinned pgvector container on 127.0.0.1
```
