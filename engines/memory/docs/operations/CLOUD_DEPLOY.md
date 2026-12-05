# Cloud deployment on Render

This runbook deploys the Catizen API (with hosted SIE proxy and self-serve auth) and
marketplace to Render using [`render.yaml`](../../render.yaml), and publishes the
unscoped `catizen` CLI package to npm.

The Blueprint provisions one managed PostgreSQL database and two Docker web services from
[`infra/render/Dockerfile`](../../infra/render/Dockerfile):

| Service | Start command | Health check |
| --- | --- | --- |
| `catizen-api` | `infra/render/start-api.sh` (runs `infra/db/migrate.mjs`, then `apps/api/src/server.ts`) | `/healthz` |
| `catizen-marketplace` | `node /app/apps/marketplace/src/server.ts` | `/healthz` |

Both services bind `0.0.0.0` and automatically honor Render's injected `PORT` environment variable.

## 1. Deploy the Blueprint

1. Push the repository to GitHub, then in Render choose **New > Blueprint** and select the repository.
2. Render reads `render.yaml` and prompts for every `sync: false` variable:

| Variable | Service | Value |
| --- | --- | --- |
| `CATIZEN_REGISTRY_SIGNING_KEY_PEM` | API | Ed25519 private key in raw PEM, `\n`-escaped PEM, or base64-encoded PEM. |
| `SIE_API_KEY` | API | Superlinked SIE Serverless API key (leave `SIE_BASE_URL` blank to use `https://api.superlinked.com`). |
| `SIE_BASE_URL` | API | Optional. Leave blank for SIE Serverless, or set to a dedicated SIE server origin. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | API | Optional. Enables GitHub OAuth sign-in alongside built-in email/password sign-in. |
| `CATIZEN_API_URL` | Marketplace | API origin with scheme, e.g. `https://catizen-api.onrender.com`. |
| `CATIZEN_MARKETPLACE_API_PUBLIC_URL` | Marketplace | Same public API origin shown in MCP quickstart and publish commands. |
| `CATIZEN_PUBLIC_URL` | Marketplace | Public marketplace origin, e.g. `https://catizen.local` (sets `Secure` cookies and GitHub OAuth callback). |
| `GITHUB_CLIENT_ID` | Marketplace | Optional. Same client ID as the API service to enable the **Continue with GitHub** button. |

Every URL must include `https://` and have no trailing slash.

### Generate the Ed25519 registry signing key

The API signs registry publication changes with an Ed25519 key loaded directly in memory from
`CATIZEN_REGISTRY_SIGNING_KEY_PEM`. Generate it locally and back it up in a password manager
(changing the key changes the registry key ID):

```sh
openssl genpkey -algorithm ED25519 | base64 -w0
```

Paste the single-line base64 output (or the raw PEM text) into `CATIZEN_REGISTRY_SIGNING_KEY_PEM`.

### Optional: GitHub OAuth sign-in

Built-in email + password signup works out of the box with zero third-party setup. To also
offer **Continue with GitHub**:

1. Create a GitHub OAuth App with callback URL:
   ```text
   https://<marketplace-host>/auth/github/callback
   ```
2. Set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` on `catizen-api`, and `GITHUB_CLIENT_ID`
   on `catizen-marketplace`.

### Verify the deployment & observability endpoints

```sh
curl -fsS https://<api-host>/healthz         # {"ready":true}
curl -fsS https://<api-host>/readyz          # {"ready":true,"database":"ready","sieProxy":"ready"}
curl -fsS https://<api-host>/metrics         # Prometheus text counters & uptime
curl -fsS https://<marketplace-host>/healthz # {"ok":true}
curl -fsS https://<marketplace-host>/readyz  # {"ready":true}
curl -fsS https://<marketplace-host>/metrics # Prometheus text counters & uptime
```

Every API response includes an `X-Request-Id` header and emits a structured JSON access log
line (`service: "catizen-api"`) without logging tokens, passwords, or request bodies.

Migrations run automatically on every API start through [`infra/db/migrate.mjs`](../../infra/db/migrate.mjs)
and are safe to repeat. Migration `001_initial.sql` enables `pgvector` (`CREATE EXTENSION IF NOT EXISTS vector`).

## 2. User onboarding (zero local Docker/SIE required)

1. Visit `https://<marketplace-host>/signup` (or click **Continue with GitHub**).
2. On `/account`, create or select an organization and mint a new API key (`imn_...`).
3. Copy the pre-filled 60-second MCP quickstart shown right below the key:

   ```sh
   export CATIZEN_API_URL="https://<api-host>"
   export CATIZEN_API_TOKEN="imn_..."
   npx catizen init --mcp --hooks
   npx catizen doctor --mcp
   ```

With only `CATIZEN_API_URL` and `CATIZEN_API_TOKEN` set, `catizen mcp`, `catizen doctor --mcp`,
and `catizen scan --sie` automatically route embeddings and reranking through the authenticated
hosted SIE proxy at `${CATIZEN_API_URL}/api/v1/sie`. Users who prefer a local or private SIE
instance can still set `SIE_BASE_URL` / `SIE_API_KEY`, which always take precedence.

See [`packages/mcp/README.md`](../../packages/mcp/README.md) for editor-specific MCP setup details.

## 3. Publish the `catizen` CLI to npm

The CLI publishes as the unscoped public npm package `catizen`. Its version comes from
`packages/cli/package.json` (currently `0.1.0`). Bump the version before every new release.

### Option A: Manual publish

```sh
npm login
npm run pack:cli                                   # writes dist/catizen-<version>.tgz
npm publish dist/catizen-<version>.tgz --access public
```

### Option B: GitHub Actions ([`.github/workflows/release-cli.yml`](../../.github/workflows/release-cli.yml))

1. Add an npm automation token with publish rights to `catizen` as repository secret `NPM_TOKEN`.
2. Ensure `packages/cli/package.json` matches the release version, then tag and push:

   ```sh
   git tag v0.1.0
   git push origin v0.1.0
   ```

The workflow runs `npm run verify`, packs the tarball, checks the version against the tag,
smoke-tests a clean install, publishes with `--provenance --access public`, and creates a
GitHub Release with `dist/catizen-<version>.tgz` attached.

To rehearse without publishing, run **Release CLI** manually via `workflow_dispatch` (its
`dry_run` input defaults to `true`).

After publishing, verify with:

```sh
npm view catizen version
npx catizen@latest --version
```
