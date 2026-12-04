FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/ ./packages/
RUN npm ci --omit=dev --ignore-scripts --workspace=@catizen/runner --workspace=@catizen/protocol
USER node
ENTRYPOINT ["node", "/app/packages/runner/src/container.ts"]
