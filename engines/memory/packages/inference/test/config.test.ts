import assert from "node:assert/strict";
import test from "node:test";
import {
  ConfigurationError,
  DEFAULT_MAX_INFLIGHT,
  inspectEnvironment,
  loadInferenceConfig,
} from "../src/index.ts";

const MODELS = {
  SIE_EMBED_MODEL: "BAAI/bge-m3",
  SIE_EXTRACT_MODEL: "urchade/gliner_multi-v2.1",
  SIE_RERANK_MODEL: "BAAI/bge-reranker-v2-m3",
};

test("requires a key or a local base URL", () => {
  assert.throws(
    () => loadInferenceConfig({ ...MODELS }),
    ConfigurationError,
  );
});

test("requires explicit model IDs", () => {
  assert.throws(
    () => loadInferenceConfig({ SIE_API_KEY: "secret" }),
    /SIE_EMBED_MODEL/,
  );
});

test("defaults to SIE Serverless when a key is present without a base URL", () => {
  const config = loadInferenceConfig({ SIE_API_KEY: "secret", ...MODELS });
  assert.equal(config.baseUrl, null);
  assert.equal(config.hasApiKey, true);
  assert.equal(config.models.embed, "BAAI/bge-m3");
  assert.equal(config.maxInflight, DEFAULT_MAX_INFLIGHT);
  assert.equal(config.cacheEnabled, true);
});

test("allows an unauthenticated loopback server", () => {
  const config = loadInferenceConfig({
    SIE_BASE_URL: "http://localhost:8080",
    ...MODELS,
  });
  assert.equal(config.baseUrl, "http://localhost:8080");
  assert.equal(config.apiKey, null);
  assert.equal(config.hasApiKey, false);
});

test("rejects plain HTTP for a non-loopback host", () => {
  assert.throws(
    () => loadInferenceConfig({ SIE_BASE_URL: "http://example.com", ...MODELS }),
    /https/,
  );
});

test("allows an explicit insecure opt-in for a trusted network", () => {
  const config = loadInferenceConfig({
    SIE_BASE_URL: "http://sie.internal:8080",
    SIE_ALLOW_INSECURE_HTTP: "true",
    ...MODELS,
  });
  assert.equal(config.baseUrl, "http://sie.internal:8080");
  assert.equal(config.allowInsecureHttp, true);
});

test("rejects credentials embedded in the base URL", () => {
  assert.throws(
    () => loadInferenceConfig({
      SIE_BASE_URL: "https://user:pass@example.com",
      ...MODELS,
    }),
    /must not embed credentials/,
  );
});

test("parses bounded request settings and budget", () => {
  const config = loadInferenceConfig({
    SIE_API_KEY: "secret",
    MAX_INFLIGHT: "2",
    SIE_MAX_BATCH: "7",
    SIE_MAX_ATTEMPTS: "2",
    SIE_BUDGET: "1.25",
    SIE_CACHE: "false",
    SIE_CACHE_NAMESPACE: "tenant-a",
    ...MODELS,
  });
  assert.equal(config.maxInflight, 2);
  assert.equal(config.maxBatchSize, 7);
  assert.equal(config.maxAttempts, 2);
  assert.equal(config.budgetCredits, 1.25);
  assert.equal(config.cacheEnabled, false);
  assert.equal(config.cacheNamespace, "tenant-a");
});

test("rejects out-of-range concurrency", () => {
  assert.throws(
    () => loadInferenceConfig({ SIE_API_KEY: "secret", MAX_INFLIGHT: "0", ...MODELS }),
    /MAX_INFLIGHT/,
  );
  assert.throws(
    () => loadInferenceConfig({ SIE_API_KEY: "secret", MAX_INFLIGHT: "65", ...MODELS }),
    /MAX_INFLIGHT/,
  );
});

test("inspects environment presence without exposing values", () => {
  const presence = inspectEnvironment({
    SIE_API_KEY: "super-secret",
    SIE_BASE_URL: "http://localhost:8080",
    MAX_INFLIGHT: "4",
  });
  assert.equal(presence.SIE_API_KEY, true);
  assert.equal(presence.SIE_BASE_URL, true);
  assert.equal(presence.MAX_INFLIGHT, true);
  assert.equal(presence.SIE_EMBED_MODEL, false);
  assert.equal(JSON.stringify(presence).includes("super-secret"), false);
});
