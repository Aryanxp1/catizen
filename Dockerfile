FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Node powers the Memory TypeScript CLI and MCP tools.
COPY --from=node:24-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:24-slim /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY . .
RUN npm ci --prefix engines/memory && npm run build --prefix engines/memory

# Run as an unprivileged user. The named volume is initialized from this directory,
# so the container keeps write access to the audit ledger.
RUN useradd --create-home --uid 10001 catizen \
    && mkdir -p /app/.catizen \
    && chown -R catizen:catizen /app
USER catizen

ENV HOST=0.0.0.0
ENV PORT=8900
EXPOSE 8900

CMD ["python", "-m", "catizen", "serve"]
