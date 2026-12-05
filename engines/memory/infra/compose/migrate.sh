#!/bin/sh
# One-shot migrator for the Catizen database.
#
# - Applies /migrations/NNN_*.sql in filename order, each file at most once,
#   tracked in public.catizen_schema_migrations.
# - Provisions the least-privilege registry reader role (SELECT on the public
#   registry views only) and sets its password from CATIZEN_READER_PASSWORD.
# - Connection settings come from the standard PG* environment variables.
# Safe to re-run: applied migrations are skipped and the role is updated in place.
set -eu

: "${PGHOST:?PGHOST is required}"
: "${PGUSER:?PGUSER is required}"
: "${PGDATABASE:?PGDATABASE is required}"
: "${PGPASSWORD:?PGPASSWORD is required}"
: "${CATIZEN_READER_PASSWORD:?CATIZEN_READER_PASSWORD is required}"

psql -X -q -v ON_ERROR_STOP=1 <<'SQL'
CREATE TABLE IF NOT EXISTS public.catizen_schema_migrations (
  filename text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
SQL

applied_files=0
for file in /migrations/[0-9][0-9][0-9]_*.sql; do
  if [ ! -f "$file" ]; then
    echo "No numbered migrations found in /migrations" >&2
    exit 1
  fi
  name=$(basename "$file")
  already=$(psql -X -At -v ON_ERROR_STOP=1 -v name="$name" <<'SQL'
SELECT count(*) FROM public.catizen_schema_migrations WHERE filename = :'name';
SQL
  )
  if [ "$already" = "1" ]; then
    echo "skip $name (already applied)"
    continue
  fi
  echo "apply $name"
  psql -X -q -v ON_ERROR_STOP=1 -f "$file"
  psql -X -q -v ON_ERROR_STOP=1 -v name="$name" <<'SQL'
INSERT INTO public.catizen_schema_migrations (filename) VALUES (:'name');
SQL
  applied_files=$((applied_files + 1))
done
echo "migrations applied in this run: $applied_files"

psql -X -q -v ON_ERROR_STOP=1 -v reader_password="$CATIZEN_READER_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE catizen_registry_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'catizen_registry_reader') \gexec
ALTER ROLE catizen_registry_reader WITH LOGIN PASSWORD :'reader_password';
GRANT USAGE ON SCHEMA catizen TO catizen_registry_reader;
GRANT SELECT ON catizen.registry_public_versions,
  catizen.registry_public_evidence,
  catizen.registry_public_changes
  TO catizen_registry_reader;
SQL
echo "registry reader role ready"

# Opt-in writable roles. They are created only when the caller supplies their
# passwords, so the default read-only stack keeps the same roles and grants.
if [ -n "${CATIZEN_API_WRITER_PASSWORD:-}" ]; then
psql -X -q -v ON_ERROR_STOP=1 -v writer_password="$CATIZEN_API_WRITER_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE catizen_api_writer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'catizen_api_writer') \gexec
ALTER ROLE catizen_api_writer WITH LOGIN PASSWORD :'writer_password';
GRANT USAGE ON SCHEMA catizen TO catizen_api_writer;
GRANT SELECT, INSERT ON catizen.users, catizen.organizations, catizen.memberships, catizen.api_tokens, catizen.user_credentials, catizen.user_identities, catizen.user_sessions, catizen.device_authorizations, catizen.community_fixes TO catizen_api_writer;
GRANT UPDATE (share_fixes_to_community) ON catizen.organizations TO catizen_api_writer;
GRANT UPDATE (status, user_id, org_id, approved_at) ON catizen.device_authorizations TO catizen_api_writer;
GRANT UPDATE (revoked_at, last_used_at) ON catizen.api_tokens TO catizen_api_writer;
GRANT UPDATE (login, email) ON catizen.user_identities TO catizen_api_writer;
GRANT UPDATE (active_org_id), DELETE ON catizen.user_sessions TO catizen_api_writer;
GRANT SELECT, INSERT, UPDATE (entry, verified_at, updated_by, updated_at) ON catizen.repo_immunity_entries TO catizen_api_writer;
GRANT SELECT, INSERT ON catizen.fix_transfer_reports TO catizen_api_writer;
GRANT SELECT, INSERT ON catizen.exploration_marks TO catizen_api_writer;
GRANT SELECT ON
  catizen.registry_public_versions,
  catizen.registry_public_evidence,
  catizen.registry_public_changes,
  catizen.api_tokens,
  catizen.api_idempotency,
  catizen.memberships,
  catizen.vaccines,
  catizen.vaccine_versions,
  catizen.publications,
  catizen.qualifications,
  catizen.qualification_evidence,
  catizen.evidence,
  catizen.approvals,
  catizen.audit,
  catizen.registry_cursor,
  catizen.jobs,
  catizen.repositories,
  catizen.snapshots,
  catizen.subscriptions,
  catizen.runs,
  catizen.findings,
  catizen.patches
  TO catizen_api_writer;
GRANT INSERT ON
  catizen.vaccines,
  catizen.vaccine_versions,
  catizen.publications,
  catizen.approvals,
  catizen.api_idempotency,
  catizen.audit,
  catizen.registry_changes,
  catizen.jobs
  TO catizen_api_writer;
REVOKE UPDATE ON
  catizen.publications,
  catizen.approvals,
  catizen.registry_cursor,
  catizen.jobs
  FROM catizen_api_writer;
REVOKE UPDATE (owner_id) ON catizen.vaccines FROM catizen_api_writer;
REVOKE UPDATE (digest) ON catizen.vaccine_versions FROM catizen_api_writer;
GRANT UPDATE (state) ON catizen.publications TO catizen_api_writer;
GRANT UPDATE (used_at) ON catizen.approvals TO catizen_api_writer;
GRANT UPDATE (last_sequence) ON catizen.registry_cursor TO catizen_api_writer;
GRANT UPDATE (state, lease_token, lease_until, worker_id) ON catizen.jobs TO catizen_api_writer;
GRANT USAGE ON SEQUENCE catizen.audit_id_seq TO catizen_api_writer;
GRANT SELECT, INSERT ON catizen.fix_cursors, catizen.fix_events TO catizen_api_writer;
GRANT UPDATE (last_sequence) ON catizen.fix_cursors TO catizen_api_writer;
GRANT EXECUTE ON FUNCTION catizen.transition_registry(catizen.sha256, catizen.publication_state, uuid, uuid, text, text) TO catizen_api_writer;
GRANT EXECUTE ON FUNCTION catizen.consume_approval(uuid, uuid, uuid, text, catizen.sha256) TO catizen_api_writer;
GRANT EXECUTE ON FUNCTION catizen.cancel_job(uuid, uuid, uuid) TO catizen_api_writer;
SQL
echo "api writer role ready"
fi

if [ -n "${CATIZEN_WORKER_PASSWORD:-}" ]; then
psql -X -q -v ON_ERROR_STOP=1 -v worker_password="$CATIZEN_WORKER_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE catizen_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'catizen_worker') \gexec
ALTER ROLE catizen_worker WITH LOGIN PASSWORD :'worker_password';
GRANT USAGE ON SCHEMA catizen TO catizen_worker;
GRANT SELECT ON catizen.jobs TO catizen_worker;
REVOKE UPDATE ON catizen.jobs FROM catizen_worker;
GRANT UPDATE (state, result, available_at, lease_token, lease_until, worker_id, attempt)
  ON catizen.jobs TO catizen_worker;
GRANT EXECUTE ON FUNCTION catizen.claim_job(uuid, uuid, interval) TO catizen_worker;
GRANT EXECUTE ON FUNCTION catizen.settle_job(uuid, uuid, uuid, uuid, catizen.job_state, jsonb, interval) TO catizen_worker;
SQL
echo "worker role ready"
fi
