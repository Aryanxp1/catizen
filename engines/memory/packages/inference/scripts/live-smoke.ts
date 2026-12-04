import {
  createInferenceClient,
  inspectEnvironment,
  loadInferenceConfig,
  ProviderError,
  redactSecret,
  type ExtractionResult,
  type InferenceConfig,
} from "../src/index.ts";

const presence = inspectEnvironment(process.env);

if (!presence.SIE_API_KEY && !presence.SIE_BASE_URL) {
  console.log(JSON.stringify({
    status: "SKIPPED",
    live: false,
    reason: "no SIE_API_KEY and no SIE_BASE_URL",
    envPresence: presence,
    noCredentialsPath:
      "Official docs support a local SIE server with no API key: docker run -p 8080:8080 -v sie-hf-cache:/app/.cache/huggingface ghcr.io/superlinked/sie-server:latest-cpu-default, then set SIE_BASE_URL=http://localhost:8080 and the three SIE_*_MODEL variables.",
  }, null, 2));
  process.exit(0);
}

const synthetic =
  "A stale completion resolved after the queued job was cancelled, so the test observed a result that should never have been applied.";
const syntheticAlt =
  "A deduplication test expects two same-key calls to share one execution.";

let config: InferenceConfig | null = null;
let client: Awaited<ReturnType<typeof createInferenceClient>> | null = null;

try {
  config = loadInferenceConfig(process.env);
  client = await createInferenceClient({ config, verifyModels: false });

  const checks = await client.verifyModels();
  const unavailable = checks.filter((check) => !check.found || check.state === "failed");
  if (unavailable.length > 0) {
    console.log(JSON.stringify({
      status: "DEGRADED",
      live: false,
      reason: "configured SIE models are unavailable",
      envPresence: presence,
      models: config.models,
      checks: checks.map((check) => ({
        modelId: check.modelId,
        found: check.found,
        state: check.state,
        latencyMs: check.latencyMs,
        error: check.error === null ? null : {
          kind: check.error.kind,
          message: check.error.message,
          requestId: check.error.requestId,
        },
      })),
    }, null, 2));
    process.exitCode = 1;
  } else {
    const extraction = await client.extract(
      { id: "smoke-evidence", text: synthetic },
      [
        { name: "failure_mode", label: "failure_mode" },
        { name: "api_operation", label: "api_operation" },
        { name: "test_framework", label: "test_framework" },
      ],
      { threshold: 0.1 },
    );
    assertExtraction(extraction, config);

    const embeddings = await client.embed([synthetic, syntheticAlt], "dense");
    if (embeddings.vectors.length !== 2) {
      throw new Error("dense embedding smoke expected two vectors");
    }
    for (const item of embeddings.items) {
      if (item.vector.length === 0) {
        throw new Error("dense embedding smoke received an empty vector");
      }
    }

    const ranked = await client.rerank(
      "stale completion after cancellation",
      [
        { id: "relevant", text: synthetic },
        { id: "irrelevant", text: "CSS grid controls two-dimensional layout in a browser." },
        { id: "control", text: syntheticAlt },
      ],
    );
    if (ranked.length !== 3) {
      throw new Error("rerank smoke expected three ranked documents");
    }
    ranked.forEach((doc, rank) => {
      if (doc.rank !== rank || !Number.isFinite(doc.score)) {
        throw new Error("rerank smoke received a malformed ranking");
      }
    });

    console.log(JSON.stringify({
      status: "PASS",
      live: true,
      envPresence: presence,
      baseUrl: config.baseUrl === null ? "serverless" : "configured",
      models: config.models,
      checks: checks.map((check) => ({
        modelId: check.modelId,
        found: check.found,
        state: check.state,
        latencyMs: check.latencyMs,
      })),
      extraction: {
        modelId: extraction.provenance.modelId,
        latencyMs: extraction.provenance.latencyMs,
        requestId: extraction.provenance.requestId,
        inputDigest: extraction.provenance.inputDigest,
        usage: extraction.provenance.usage,
        entityCount: extraction.entities.length,
        fields: extraction.fields.map((field) => ({
          field: field.field,
          label: field.label,
          valueCount: field.values.length,
        })),
      },
      embedding: {
        mode: embeddings.mode,
        vectorCount: embeddings.vectors.length,
        dimensions: embeddings.vectors.map((vector) => vector.length),
        requests: embeddings.items.map((item) => ({
          index: item.index,
          modelId: item.provenance.modelId,
          latencyMs: item.provenance.latencyMs,
          requestId: item.provenance.requestId,
          inputDigest: item.provenance.inputDigest,
          usage: item.provenance.usage,
        })),
      },
      rerank: {
        top: ranked[0] === undefined ? null : {
          index: ranked[0].index,
          id: ranked[0].id,
          score: ranked[0].score,
          rank: ranked[0].rank,
          modelId: ranked[0].provenance.modelId,
          requestId: ranked[0].provenance.requestId,
          latencyMs: ranked[0].provenance.latencyMs,
          inputDigest: ranked[0].provenance.inputDigest,
          usage: ranked[0].provenance.usage,
        },
        order: ranked.map((doc) => doc.id),
      },
      budget: client.budgetStatus(),
    }, null, 2));
  }
} catch (error) {
  const providerError = error instanceof ProviderError
    ? error
    : new ProviderError(redactSecret(error instanceof Error ? error.message : String(error), config?.apiKey ?? null), {
      kind: "unknown",
      operation: "smoke",
      retryable: false,
      attempts: 1,
      cause: error,
    });
  console.log(JSON.stringify({
    status: providerError.inferenceStatus,
    live: false,
    envPresence: presence,
    error: {
      kind: providerError.kind,
      message: providerError.message,
      modelId: providerError.modelId,
      statusCode: providerError.statusCode,
      requestId: providerError.requestId,
      retryable: providerError.retryable,
      attempts: providerError.attempts,
    },
    budget: client === null ? null : client.budgetStatus(),
  }, null, 2));
  process.exitCode = 1;
} finally {
  if (client !== null) {
    await client.close().catch(() => undefined);
  }
}

function assertExtraction(result: ExtractionResult, activeConfig: InferenceConfig): void {
  if (result.fields.length !== 3) {
    throw new Error("extraction smoke expected three typed fields");
  }
  if (!Array.isArray(result.entities)) {
    throw new Error("extraction smoke expected an entities array");
  }
  if (result.provenance.modelId !== activeConfig.models.extract) {
    throw new Error("extraction smoke received an unexpected model id");
  }
  if (result.provenance.inputDigest.length !== 64) {
    throw new Error("extraction smoke expected a SHA-256 input digest");
  }
}
