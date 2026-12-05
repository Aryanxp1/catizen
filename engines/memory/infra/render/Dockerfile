# syntax=docker/dockerfile:1
# Shared image for the Render Blueprint services in render.yaml.
# Build context is the repository root. The same image runs the API
# (dockerCommand: /app/infra/render/start-api.sh) and the marketplace
# (dockerCommand: node /app/apps/marketplace/src/server.ts).

ARG NODE_IMAGE=node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

FROM ${NODE_IMAGE}
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/ ./apps/
COPY packages/ ./packages/
COPY infra/db/ ./infra/db/
COPY data/ ./data/
COPY --chmod=0755 infra/render/start-api.sh ./infra/render/start-api.sh
RUN npm ci --omit=dev --ignore-scripts
USER node
CMD ["/app/infra/render/start-api.sh"]
