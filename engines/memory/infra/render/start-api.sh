#!/bin/sh
# API container entrypoint for Render. Applies idempotent migrations, then
# serves the API. Migrations run on every start and are safe to repeat.
# apps/api reads CATIZEN_REGISTRY_SIGNING_KEY_PEM directly in memory.
set -eu

node /app/infra/db/migrate.mjs
exec node /app/apps/api/src/server.ts
