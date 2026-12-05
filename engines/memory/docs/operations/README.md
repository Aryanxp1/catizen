# Catizen operations (local Compose stack)

This runbook covers the Compose stack in `infra/compose/`: PostgreSQL with pgvector, a one-shot migrator, the registry API, and the marketplace. It runs locally on `127.0.0.1` only. The default stack is read-only; an opt-in override adds scoped write roles and a leased worker (see "Writable stack" below).

Every command below was run against the stack in this worktree on Docker Engine 29.10.1 (rootless, confirmed by `docker info`) with Compose v5.8.1. The commands run from the repository root.

## Prerequisites

- Rootless Docker with BuildKit. Builds use `build.network: host` so package installs can resolve DNS.
- Free host ports `4100` and `4200` on `127.0.0.1` (or set the host port variables below). Port `5432` is not published.
- The images are pinned by digest: `node:24.23.0-bookworm-slim` (same digest as `packages/runner/Dockerfile`) and `pgvector/pgvector` (same digest as `infra/db/README.md`).

## Configuration

```sh
cp infra/compose/.env.example infra/compose/.env
chmod 600 infra/compose/.env
# Fill POSTGRES_PASSWORD and CATIZEN_READER_PASSWORD, e.g.:
openssl rand -hex 24
```

`infra/compose/.env` is git-ignored by the root `.gitignore` and excluded from the image build context. Do not commit it or paste its contents into tickets or logs. Use hex values for `CATIZEN_READER_PASSWORD`, because it is embedded in the API connection URL.

Compose reads these keys from the env file:

| Key | Required | Purpose |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | yes | Password for `catizen_owner`, the database owner used by migrations and backups |
| `CATIZEN_READER_PASSWORD` | yes | Password for `catizen_registry_reader`, the API's least-privilege login |
| `CATIZEN_API_HOST_PORT` | no (default `4100`) | Host port on `127.0.0.1` for the API |
| `CATIZEN_MARKETPLACE_HOST_PORT` | no (default `4200`) | Host port on `127.0.0.1` for the marketplace |

## Bring-up

```sh
docker compose -f infra/compose/compose.yaml --env-file infra/compose/.env config > /dev/null
docker compose -f infra/compose/compose.yaml --env-file infra/compose/.env up -d --build --wait --wait-timeout 300
```

The first `config` command renders the file and fails if a required key is missing. `up --wait` returns when `postgres`, `api`, and `marketplace` are healthy. The `migrate` service is one-shot and shows `exited (0)`, which counts as success.

Observed output of the successful `up` (abridged):

```
Container catizen-postgres-1 Healthy
Container catizen-migrate-1 Exited
Container catizen-api-1 Healthy
Container catizen-marketplace-1 Healthy
```

## Health

```sh
docker compose -f infra/compose/compose.yaml --env-file infra/compose/.env ps -a
curl -sS -i http://127.0.0.1:4100/healthz     # 200, body {"ready":true}
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4200/   # 200
```

`/healthz` returns `503` with `NOT_READY` when the registry view or the `vector` extension is missing (from `apps/api/src/registry.ts`; this failure path was not exercised). PostgreSQL itself is checked by `pg_isready` inside its container. PostgreSQL has no host port, so the check is only available through Compose:

```sh
docker compose -f infra/compose/compose.yaml --env-file infra/compose/.env exec -T postgres \
  sh -c 'pg_isready -h 127.0.0.1 -p 5432 -U catizen_owner -d catizen'
```

## Migrations

`migrate` runs on every `up`, before the API starts. It applies each `infra/db/NNN_*.sql` file at most once, in filename order, and records the file in `public.catizen_schema_migrations`. It then sets the `catizen_registry_reader` password from `CATIZEN_READER_PASSWORD` and grants `SELECT` on the three public registry views only. Re-running is safe.

First run (observed):

```
migrate-1 | apply 001_initial.sql
migrate-1 | apply 002_public_registry.sql
migrate-1 | migrations applied in this run: 2
migrate-1 | registry reader role ready
```

Re-run (observed): both files print `skip ... (already applied)`, and the role line still prints.

Each SQL file runs with `ON_ERROR_STOP=1`, and each file manages its own transaction. The file and its tracking row are applied in two steps, so a crash between them leaves the file applied but unrecorded. The next run then re-applies it, and `CREATE SCHEMA catizen` in `001_initial.sql` fails, which stops the migrator without changing the database. Recovery is to insert the missing row into `public.catizen_schema_migrations` by hand. This was not exercised.

Check the reader's scope (observed):

```
reader view ok, changes rows: 0          # SELECT on catizen.registry_public_changes
base table denied: permission denied for table vaccines
```


## Writable stack (opt-in)

The default `compose.yaml` stays read-only and keeps the same reader role. Adding `compose.writable.yaml` turns on the API write routes and starts a leased worker. `migrate.sh` creates the two extra logins only when their passwords are supplied, so the default stack never creates them.

| Role | Use | Explicit grants |
| --- | --- | --- |
| `catizen_registry_reader` | Default read-only API | `USAGE` on schema `catizen`; `SELECT` on the three public registry views only (unchanged) |
| `catizen_api_writer` | Writable API | Registry and organization reads, API inserts, and updates to the publication state, approval consumption, registry cursor, and job cancellation columns |
| `catizen_worker` | Job queue | Reads jobs, updates lease and result columns, and executes `claim_job` and `settle_job` |

The API and worker connect as their roles; neither uses the owner URL. The owner password is still used by `migrate` and backup/restore only.

### Configure and start

```sh
# Merge the extra keys into the existing env file, then fill them in.
cp infra/compose/writable.env.example infra/compose/.env   # or append its keys to an existing .env
mkdir -p infra/compose/secrets
chmod 0700 infra/compose/secrets
openssl genpkey -algorithm ed25519 -out infra/compose/secrets/registry-signing-key.pem
chmod 0444 infra/compose/secrets/registry-signing-key.pem  # see the key-permission note below

docker compose -p catizen-writable \
  -f infra/compose/compose.yaml \
  -f infra/compose/compose.writable.yaml \
  --env-file infra/compose/.env up -d --build --wait --wait-timeout 300
```

The override replaces the base port list, so only `127.0.0.1:14110` (API) and `127.0.0.1:14220` (marketplace) are published. Set `CATIZEN_WRITABLE_API_HOST_PORT` / `CATIZEN_WRITABLE_MARKETPLACE_HOST_PORT` to move them.

Set `CATIZEN_MARKETPLACE_API_TOKEN` to an organization token with the `read` scope to enable the local repository and run pages. See the [demo](../demo/README.md) for provisioning disposable actors and credentials.

The signing key is a read-only bind mount at `/run/secrets/registry_signing_key`; Compose `secrets:` was not used because it mounts the file root-owned mode `0400`, which the non-root `node` user cannot read. Under rootless Docker the host uid is mapped to container root, so a `0400` host file also appears root-owned. For this local runbook `chmod 0444` is required; keep the key outside git (`infra/compose/secrets/` is ignored) and use a real secret store plus a properly mapped uid in non-local deployments.

Check jobs only see two approved read-only binds: `CATIZEN_WORKER_REPO_ROOT_HOST` at `/srv/repos` and `CATIZEN_WORKER_LOCK_ROOT_HOST` at `/srv/locks`. The defaults are the empty `infra/compose/worker-mounts/{repos,locks}` directories, so every check is denied until an operator mounts approved paths. The worker has no Docker socket, no privileged mode, `cap_drop: ALL`, `no-new-privileges`, and a read-only root filesystem. The app image includes `git`; because rootless Docker maps mount ownership to a different uid, the worker sets `GIT_CONFIG_*` `safe.directory=*` for the approved mounts only.

### Observed verification

Default stack (project `catizen-ro-verify`, ports `14100`/`14200`):

```
api /healthz 200
marketplace / 200
POST /api/v1/jobs -> 503 {"code":"WRITES_DISABLED",...}
pg_roles: catizen_owner, catizen_registry_reader
reader SELECT on catizen.vaccines -> false
```

Writable stack (project `catizen-writable`, ports `14110`/`14220`):

```
postgres, migrate (exit 0), api, marketplace, worker -> healthy
migrate: api writer role ready / worker role ready
API env: user=catizen_api_writer writes=1   worker env: user=catizen_worker
worker: Privileged=false ReadonlyRootfs=true CapDrop=[ALL] mounts=[/srv/locks,/srv/repos] no docker.sock
no token POST /api/v1/versions -> 401
read-only scope POST /api/v1/versions -> 403
writer POST /api/v1/versions -> 201
writer transition to pending_review -> 200
writer GET another tenant's job -> 404
check repoPath=/etc -> failed {"code":"PATH_NOT_ALLOWED"} attempt=1
check repoPath=/srv/repos with an empty-vaccine lock -> succeeded {"exitCode":0,"results":[]}
```

Least-privilege denials (observed with `SET ROLE`):

```
writer: SELECT chunks -> permission denied; UPDATE vaccine_versions(SemVer) -> permission denied;
        UPDATE vaccines(org_id) -> permission denied
worker: SELECT vaccines -> permission denied; INSERT jobs -> permission denied;
        EXECUTE transition_registry -> false
reader: SELECT vaccines/api_tokens -> false
```

### Local runner limitation

The worker container intentionally has no Docker CLI or socket. A lock that selects an image-backed vaccine therefore fails at `docker image inspect` or `runIsolated` (`SETUP_FAILED` / `INVALID_CHECK_INPUT`, exit 3) instead of executing. Index-only and empty-lock checks, path-scope rejection, queue claim/settle, and job settlement work in the container. Run image-backed checks on a host with Docker access using the same worker command; do not give this container the Docker socket.

## Backup and restore

Backups use `pg_dump --format=custom --no-owner` through `docker compose exec`. The password comes from the container's environment, so it never appears on the host command line.

```sh
infra/compose/backup.sh /tmp/catizen-check.dump
# Default location: infra/compose/backups/catizen-<UTC timestamp>.dump (git-ignored, mode 0600)
```

Observed: `backup written: /tmp/compose-ops-backup-1.dump (68000 bytes)`. A dump contains registry data, so keep it outside git and treat it as sensitive.

Restore is destructive and requires `--yes`:

```sh
infra/compose/restore.sh /tmp/catizen-check.dump        # refuses, exit 2
infra/compose/restore.sh /tmp/catizen-check.dump --yes
```

`restore.sh` validates the archive with `pg_restore --list`, stops `api` and `marketplace`, runs `pg_restore --clean --if-exists --no-owner --single-transaction --exit-on-error`, then starts the stopped services again with `up -d --wait`. The restore needs the reader role that `migrate` creates, because the dump keeps its `GRANT` statements. Run `up` before restoring into a new volume.

Marker test (observed): a row was inserted before the backup, a second row after it, and the restore was run.

```
--- state before restore:
compose-marker-after
compose-marker-before
--- restore complete from: /tmp/compose-ops-backup-1.dump
--- state after restore:
compose-marker-before
```

The reader still reads `registry_public_changes` after the restore, and the API returned `200` on `/healthz` and `/` afterwards.

## Resource limits

| Service | CPU | Memory | Root filesystem | Notes |
| --- | --- | --- | --- | --- |
| `postgres` | 2 | 1 GiB | read-only, `/tmp` and `/var/run/postgresql` on tmpfs, data in volume `pgdata` | runs as `999:999` |
| `api` | 0.5 | 256 MiB | read-only, `/tmp` on tmpfs | runs as `node` |
| `marketplace` | 0.5 | 256 MiB | read-only, `/tmp` on tmpfs | runs as `node` |
| `migrate` | 0.5 | 256 MiB | read-only, `/tmp` on tmpfs | runs as `postgres`, exits after migrating |
| `worker` (opt-in) | 0.5 | 256 MiB | read-only, `/tmp` on tmpfs | runs as `node`; no Docker socket, no privileged mode |

Every service has `cap_drop: ALL`, `no-new-privileges`, and `init: true`. Inspection of the running containers confirmed `ReadonlyRootfs=true`, `CapDrop=[ALL]`, the `no-new-privileges` option, and the memory and CPU values above. A write to `/app` inside the API container fails with `Read-only file system`. `postgres` has no host port binding.

## Missing-key behavior

Compose fails before any container starts. Observed with `POSTGRES_PASSWORD` empty:

```
error while interpolating services.migrate.environment.PGPASSWORD: required variable POSTGRES_PASSWORD is missing a value: Set POSTGRES_PASSWORD in infra/compose/.env (see .env.example)
error while interpolating services.postgres.environment.POSTGRES_PASSWORD: required variable POSTGRES_PASSWORD is missing a value: Set POSTGRES_PASSWORD in infra/compose/.env (see .env.example)
```

Exit status was `1`. The same happens when the key is absent from the file.

## Redaction

- `docker compose ... config` prints the resolved secrets. Redact `PASSWORD` and `CATIZEN_DATABASE_URL` values before sharing the output.
- Compose passes the secrets as container environment variables, so `docker inspect` shows them to anyone with Docker access on this host. A Docker secret or a file mounted from the host would avoid that; the current setup does not use one.
- API errors return a correlation ID and a fixed message, not the database error. Server-side logs print `Registry request failed (<id>)` without the query text.
- Backup and restore print only paths and byte counts, not data.

## Teardown

```sh
docker compose -f infra/compose/compose.yaml --env-file infra/compose/.env down        # keeps pgdata
docker compose -f infra/compose/compose.yaml --env-file infra/compose/.env down -v     # deletes pgdata
```

`down -v` deletes the `catizen_pgdata` volume. Take a backup first if the data matters. Observed: `down -v` removed the containers, networks, and the volume.

## Known gaps

- The worker is opt-in (`compose.writable.yaml`). It cannot run image-backed checks because the container has no Docker access; only path-scope, queue claim/settle, and index-only/no-op checks were exercised there. Image-backed execution still needs a host runner.
- The writable signing key is a local file bind mount. Production should use a secret manager or a Docker secret with an ownership mapping the API user can read.
- Worker metrics are available inside its container on port 4300. The local stack has no metrics collection, log shipping, or TLS.
- The [locked-check GitHub workflow template](../../.github/workflows/catizen-check.yml.example) requires an approved lock and a matching image archive from the target repository's pipeline.
- The API checks scoped tokens for private reads and writes. Token-backed marketplace pages are intended for a trusted local operator.
