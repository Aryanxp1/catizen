#!/usr/bin/env bash
# Replaces the catizen database contents with a dump written by backup.sh.
#
# Usage: infra/compose/restore.sh <dump-file> --yes
# Destructive: drops and recreates the objects in the dump. Requires --yes.
# Runs against the stack created by `up` (the registry reader role must exist,
# because the dump keeps its GRANT statements). API and marketplace are stopped
# during the restore and started again afterwards.
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
compose_file="$script_dir/compose.yaml"
app_services=(api marketplace)

dump=${1:-}
if [[ -z "$dump" || "${2:-}" != "--yes" ]]; then
  echo "usage: restore.sh <dump-file> --yes" >&2
  echo "refusing to run: this drops and replaces the catizen database objects in the dump." >&2
  exit 2
fi
if [[ ! -f "$dump" ]]; then
  echo "dump not found: $dump" >&2
  exit 2
fi

compose() { docker compose -f "$compose_file" "$@"; }

# Validate the archive before touching the database.
compose exec -T postgres pg_restore --list < "$dump" > /dev/null

compose stop "${app_services[@]}" > /dev/null
compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" exec pg_restore --host=127.0.0.1 --port=5432 --username=catizen_owner --dbname=catizen --clean --if-exists --no-owner --single-transaction --exit-on-error' \
  < "$dump"

# Starting the API re-runs migrate, which is idempotent on the restored schema.
compose up -d --wait "${app_services[@]}"
echo "restore complete from: $dump"
