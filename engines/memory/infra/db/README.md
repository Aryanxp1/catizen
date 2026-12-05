# Catizen database

Apply the migrations in numeric order to a fresh PostgreSQL 17 database with pgvector. They use a dedicated `catizen` schema and grant no schema, table, or function access to `PUBLIC`.

The service must validate and canonicalize each manifest before inserting it. PostgreSQL verifies that the stored text matches the manifest and the submitted SHA-256 digest. A registry transition consumes the matching approval, checks publication eligibility, and records the audit event and change cursor in one transaction. The service signs and verifies registry changes. The signature field in this migration stores the signature supplied by the service.

Jobs are leased by organization. The worker must present the current lease token to settle a job. Reclaiming an expired lease or cancelling a job invalidates that token. A waiting job resumes only with an approval for its request digest.

Migration 005 adds snapshot timestamps and optional private repair artifacts. Existing snapshots share their migration timestamp because their creation times were never stored. New snapshots sort by their creation time and ID. Repair diff text must match its stored SHA-256 digest. The scoped API can show it with the verification summary when both were imported from reviewed evidence.

## Local smoke

Start an ephemeral database with no network access and run both SQL files through its local socket.

```sh
docker run --rm -d --network none --name catizen-db-smoke \
  --tmpfs /var/lib/postgresql/data -e POSTGRES_HOST_AUTH_METHOD=trust \
  pgvector/pgvector@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd
docker exec catizen-db-smoke pg_isready -U postgres
docker exec -i catizen-db-smoke psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres < infra/db/001_initial.sql
docker exec -i catizen-db-smoke psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres < infra/db/002_public_registry.sql
docker exec -i catizen-db-smoke psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres < infra/db/smoke.sql
docker stop catizen-db-smoke
```

The smoke transaction rolls back its fixtures. It checks hash and version immutability, qualification and approval gates, publication and revocation order, lease recovery, cancellation, and approval to resume a waiting job.
