ARG RUNNER_IMAGE=catizen-runner:kickoff
FROM ${RUNNER_IMAGE} AS build
USER root
WORKDIR /subject
COPY package.json package-lock.json ./
RUN npm ci --include=dev --ignore-scripts
COPY source/ ./source/
RUN ./node_modules/.bin/tsc --ignoreConfig --target ES2024 --module NodeNext --types node --strict --skipLibCheck --outDir dist source/index.ts \
  && npm prune --omit=dev --ignore-scripts

FROM ${RUNNER_IMAGE}
ARG TARGET_SHA
LABEL org.catizen.source.revision=${TARGET_SHA}
COPY --from=build /subject/package.json /subject/package.json
COPY --from=build /subject/node_modules /subject/node_modules
COPY --from=build /subject/dist /subject/dist
