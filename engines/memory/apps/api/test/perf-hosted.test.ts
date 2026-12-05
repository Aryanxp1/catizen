import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { handleSieProxy } from "../src/sie-proxy.ts";

const timingPattern = /^(?:auth|db|sie|cache|total|body);(?:dur=[0-9]+(?:\.[0-9]+)?|desc=[a-z]+)$/;

test("hosted SIE cache is authenticated, bounded by request semantics, and coalesces misses", async () => {
  const counts = new Map<string, number>();
  const upstream = createServer((request, response) => {
    const operation = request.url?.split("/")[2] ?? "unknown";
    counts.set(operation, (counts.get(operation) ?? 0) + 1);
    request.resume();
    request.on("end", async () => {
      await delay(150);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ operation, ok: true }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;
  const prior = { enabled: process.env.CATIZEN_SIE_PROXY, base: process.env.SIE_BASE_URL, key: process.env.SIE_API_KEY };
  process.env.CATIZEN_SIE_PROXY = "1";
  process.env.SIE_BASE_URL = `http://127.0.0.1:${upstreamPort}`;
  process.env.SIE_API_KEY = "test-upstream-key";
  const api = createServer(async (request, response) => {
    try {
      const handled = await handleSieProxy(request, response, new URL(request.url ?? "/", "http://local").pathname, async (req) => {
        if (req.headers.authorization !== "Bearer valid-test-token") throw Object.assign(new Error("unauthorized"), { status: 401 });
      });
      if (!handled) response.writeHead(404).end();
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ status }));
    }
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const apiPort = (api.address() as { port: number }).port;
  const base = `http://127.0.0.1:${apiPort}`;
  const send = async (operation: "encode" | "score", payload: unknown, authenticated = true) => {
    const started = performance.now();
    const response = await fetch(`${base}/api/v1/sie/v1/${operation}/mock-model`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authenticated ? { authorization: "Bearer valid-test-token" } : {}) },
      body: JSON.stringify(payload),
    });
    const elapsed = performance.now() - started;
    await response.arrayBuffer();
    return { response, elapsed };
  };
  const assertTiming = (header: string | null) => {
    assert.ok(header, "Server-Timing is present");
    for (const segment of header.split(", ")) assert.match(segment, timingPattern, segment);
    assert.match(header, /(?:^|, )sie;dur=[0-9]+(?:\.[0-9]+)?/);
    assert.match(header, /(?:^|, )cache;desc=(?:hit|miss|bypass)/);
  };

  try {
    const cold = await send("encode", { input: ["cold"], model: "mock-model" });
    assert.equal(cold.response.status, 200);
    assert.equal(cold.response.headers.get("x-catizen-cache"), "MISS");
    assertTiming(cold.response.headers.get("server-timing"));
    assert.ok(Number(/sie;dur=([\d.]+)/.exec(cold.response.headers.get("server-timing")!)?.[1]) >= 140);
    assert.equal(counts.get("encode"), 1);

    const warm = await send("encode", { model: "mock-model", input: ["cold"] });
    assert.equal(warm.response.headers.get("x-catizen-cache"), "HIT");
    assert.ok(warm.elapsed < 50, `warm cache took ${warm.elapsed.toFixed(1)}ms`);
    assert.equal(counts.get("encode"), 1);

    const concurrentPayload = { input: ["coalesced"], model: "mock-model" };
    const beforeConcurrent = counts.get("encode") ?? 0;
    const concurrent = await Promise.all(Array.from({ length: 6 }, () => send("encode", concurrentPayload)));
    assert.equal(counts.get("encode"), beforeConcurrent + 1, "concurrent identical misses make one upstream call");
    assert.ok(concurrent.every(({ response }) => response.status === 200));

    const rerank = await send("score", { query: "q", documents: ["d"] });
    assert.equal(rerank.response.headers.get("x-catizen-cache"), "MISS");
    assertTiming(rerank.response.headers.get("server-timing"));
    const rerankWarm = await send("score", { documents: ["d"], query: "q" });
    assert.equal(rerankWarm.response.headers.get("x-catizen-cache"), "HIT");
    assert.ok(rerankWarm.elapsed < 50, `warm rerank cache took ${rerankWarm.elapsed.toFixed(1)}ms`);
    console.log(`PERF-06 encode cold=${cold.elapsed.toFixed(1)}ms warm=${warm.elapsed.toFixed(1)}ms; encode concurrent count=${concurrent.length} wall=${Math.max(...concurrent.map((item) => item.elapsed)).toFixed(1)}ms upstream_calls=1; score cold=${rerank.elapsed.toFixed(1)}ms warm=${rerankWarm.elapsed.toFixed(1)}ms`);

    const denied = await send("encode", { input: ["cold"], model: "mock-model" }, false);
    assert.equal(denied.response.status, 401, "cached responses still require authentication");
    assert.equal(counts.get("encode"), beforeConcurrent + 1, "unauthenticated cache access never reaches upstream");
  } finally {
    await Promise.all([
      new Promise<void>((resolve) => api.close(() => resolve())),
      new Promise<void>((resolve) => upstream.close(() => resolve())),
    ]);
    for (const key of ["CATIZEN_SIE_PROXY", "SIE_BASE_URL", "SIE_API_KEY"] as const) {
      const value = key === "CATIZEN_SIE_PROXY" ? prior.enabled : key === "SIE_BASE_URL" ? prior.base : prior.key;
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
