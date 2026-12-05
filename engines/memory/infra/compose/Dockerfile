# syntax=docker/dockerfile:1
# Build context is the repository root (see compose.yaml).
#   app     - Node runtime with the api, marketplace, and TCP forwarder sources.
#   migrate - PostgreSQL client image with the numbered infra/db migrations.

ARG NODE_IMAGE=node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
ARG PGVECTOR_IMAGE=pgvector/pgvector@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd

FROM ${NODE_IMAGE} AS app
# The worker runs check jobs in-process and the indexer shells out to git.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/ ./apps/
COPY packages/ ./packages/
RUN npm ci --omit=dev --ignore-scripts
USER node

FROM ${PGVECTOR_IMAGE} AS migrate
RUN mkdir /migrations
COPY infra/db/[0-9][0-9][0-9]_*.sql /migrations/
COPY --chmod=0555 infra/compose/migrate.sh /usr/local/bin/catizen-migrate
USER postgres
ENTRYPOINT ["/usr/local/bin/catizen-migrate"]
