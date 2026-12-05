ARG RUNNER_IMAGE=catizen-runner:kickoff
FROM ${RUNNER_IMAGE} AS build
USER root
WORKDIR /subject
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY source/index.js ./index.js
COPY source/src/ ./src/

FROM ${RUNNER_IMAGE}
ARG TARGET_SHA
LABEL org.catizen.source.revision=${TARGET_SHA}
COPY --from=build /subject/package.json /subject/package.json
COPY --from=build /subject/node_modules /subject/node_modules
COPY --from=build /subject/index.js /subject/index.js
COPY --from=build /subject/src /subject/src
