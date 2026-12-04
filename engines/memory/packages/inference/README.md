# @catizen/inference

Bounded adapter over the official SIE TypeScript SDK (`@superlinked/sie-sdk`) for the three day-one stages in the technical design: typed extraction, dense embedding and reranking.

Sources used for the integration:

- SIE quickstart: <https://superlinked.com/docs/quickstart>
- SIE TypeScript SDK reference: <https://superlinked.com/docs/reference/typescript-sdk>
- SIE extraction reference: <https://superlinked.com/docs/extract>
- Official npm package: <https://www.npmjs.com/package/@superlinked/sie-sdk>

## Configuration

`loadInferenceConfig` validates the environment before any request. Model IDs are explicit and are checked on startup by `createInferenceClient` unless `verifyModels: false` is passed.

| Variable | Behaviour |
| --- | --- |
| `SIE_API_KEY` | Optional for a loopback/local server, required for SIE Serverless. Never logged. |
| `SIE_BASE_URL` | Hosted or local endpoint. Non-loopback plain HTTP is rejected unless `SIE_ALLOW_INSECURE_HTTP=true`. |
| `SIE_EMBED_MODEL` | Dense embedding model ID. Required. |
| `SIE_EXTRACT_MODEL` | GLiNER-family extraction model ID. Required. |
| `SIE_RERANK_MODEL` | Reranker model ID. Required. |
| `MAX_INFLIGHT` | Concurrent provider requests. Default `4`. |
| `SIE_BUDGET` | Per-client (per-job) credit cap. Missing usage is recorded as unknown, never as zero. |
| `SIE_MAX_BATCH` | Maximum items per provider request. Default `32`. |
| `SIE_MAX_ATTEMPTS` | Retry attempt limit for transient failures. Default `3`. |
| `SIE_TIMEOUT_MS` | Per-attempt SDK timeout. Default `60000`. |
| `SIE_WAIT_FOR_CAPACITY` | Whether the SDK waits out provisioning. Default `false` so this adapter can apply bounded retries. |
| `SIE_CACHE` | Cache approved deterministic embeddings/extraction inputs. Default `true`. |
| `SIE_CACHE_NAMESPACE` | Namespace for a shared cache. Default `default`. |

`SIE_ALLOW_INSECURE_HTTP`, `SIE_RETRY_BASE_MS`, `SIE_RETRY_MAX_MS` and `SIE_CACHE_NAMESPACE` are additional operational controls.

## Usage

```ts
import {
  createInferenceClient,
  loadInferenceConfig,
} from "@catizen/inference";

const client = await createInferenceClient({
  config: loadInferenceConfig(process.env),
});

const extraction = await client.extract(
  { id: "issue-1", text: "A stale completion applied after cancellation." },
  [
    { name: "failure_mode", label: "failure_mode" },
    { name: "api_operation", label: "api_operation" },
  ],
);

const embeddings = await client.embed(["one contract", "another contract"]);
const ranked = await client.rerank("stale completion after cancellation", [
  { id: "candidate-1", text: "Cancellation settles before the result is applied." },
  { id: "candidate-2", text: "Unrelated documentation." },
]);

await client.close();
```

Every result carries `provider`, `modelId`, `latencyMs`, `requestId`, `inputDigest` and `usage` (or `null` when the provider did not report it).

## Failures

Provider failures are `ProviderError` instances with a stable `kind`: `authentication`, `authorization`, `configuration`, `invalid_request`, `rate_limit`, `timeout`, `unavailable`, `budget_exhausted`, `schema` or `unknown`. `retryable` and `inferenceStatus` (`DEGRADED` or `INCONCLUSIVE`) are available to callers. Provider outages throw; they never produce a successful empty result.

Transient 429/5xx/timeouts are retried with bounded jittered backoff and `Retry-After` guidance. Authentication, schema and other terminal errors are not retried.

## Unit tests and live smoke

```bash
npm run typecheck
npm test
npm run smoke
```

Unit tests use Node's built-in `node:test` and inject a transport with the native SDK method/result shapes. They do not call the network.

`npm run smoke` uses synthetic public text and fails closed. With no `SIE_API_KEY` and no `SIE_BASE_URL` it reports `SKIPPED` rather than claiming a live pass.

### No-credentials local path

Official SIE documentation supports a local server without an API key:

```bash
docker run -p 127.0.0.1:8080:8080 \
  -v sie-hf-cache:/app/.cache/huggingface \
  ghcr.io/superlinked/sie-server@sha256:ddb4e1978ce0aa849d0bea0843b5fe1f76e57e2d0b5cc907ef25401f4a79d85f
```

Then run:

```bash
SIE_BASE_URL=http://localhost:8080 \
SIE_EMBED_MODEL=sentence-transformers/all-MiniLM-L6-v2 \
SIE_EXTRACT_MODEL=urchade/gliner_multi-v2.1 \
SIE_RERANK_MODEL=cross-encoder/ms-marco-MiniLM-L-6-v2 \
npm run smoke -w @catizen/inference
```

The pinned image was verified on Linux amd64. The smoke returned four extraction entities, two 384-dimensional vectors, and ranked the relevant example first. This server returned neither request IDs nor usage. Models download on first use, so wait for them to load if the server returns HTTP 503 during startup.
