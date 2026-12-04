import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { packMessage, unpackMessage } from "@superlinked/sie-sdk";
import {
  DEFAULT_HOSTED_SIE_EMBED_MODEL,
  DEFAULT_HOSTED_SIE_RERANK_MODEL,
  resolveHostedSieEnvironment,
} from "../src/fix-sync.ts";
import { fixInstructions, registerFixTools } from "../src/fix-tools.ts";

const token = "tok-hosted-5c2e8a1f9d3b4067";
const embedModel = DEFAULT_HOSTED_SIE_EMBED_MODEL;
const rerankModel = DEFAULT_HOSTED_SIE_RERANK_MODEL;

const fix = {
  title: "Retry lost the saved result",
  symptom: "A repeated request created another memory entry.",
  context: "The client retried after its connection closed.",
  resolution: "Use a digest of canonical fix content as the primary key.",
  verification: { check: "node --test packages/mcp/test/hosted-sie.test.ts", outcome: "passed" as const },
};

interface SieRequest { kind: "encode" | "score" | "models"; path: string; authorization?: string }

function readBody(request: IncomingMessage) {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

// Stands in for apps/api: the fix feed at /api/v1/fixes and the authenticated SIE proxy at /api/v1/sie.
async function withHostedApi(run: (baseUrl: string, sieRequests: SieRequest[], fixEvents: string[]) => Promise<void>) {
  const sieRequests: SieRequest[] = [];
  const fixEvents: string[] = [];
  let sequence = 0;
  const server: Server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const authorized = request.headers.authorization === `Bearer ${token}`;
    const send = (status: number, body: unknown, type = "application/json") => {
      response.writeHead(status, { "content-type": type });
      response.end(type === "application/json" ? JSON.stringify(body) : body);
    };
    try {
      if (url.pathname === "/api/v1/fixes" && request.method === "GET") {
        if (!authorized) return send(401, { code: "UNAUTHORIZED" });
        return send(200, { items: [], nextCursor: "0", hasMore: false });
      }
      if (url.pathname === "/api/v1/fixes" && request.method === "POST") {
        if (!authorized) return send(401, { code: "UNAUTHORIZED" });
        const event = JSON.parse((await readBody(request)).toString("utf8")) as { eventId: string };
        fixEvents.push(event.eventId);
        sequence += 1;
        return send(200, { eventId: event.eventId, sequence: String(sequence), duplicate: false });
      }
      if (url.pathname.startsWith("/api/v1/sie/")) {
        const route = url.pathname.slice("/api/v1/sie".length);
        const kind = route.startsWith("/v1/encode/") ? "encode"
          : route.startsWith("/v1/score/") ? "score"
          : route.startsWith("/v1/models/") ? "models" : undefined;
        if (!kind) return send(404, { code: "NOT_FOUND" });
        sieRequests.push({ kind, path: url.pathname, authorization: request.headers.authorization });
        if (!authorized) return send(401, { code: "UNAUTHORIZED" });
        if (kind === "models") return send(200, { id: decodeURIComponent(route.slice("/v1/models/".length)) });
        const model = decodeURIComponent(route.slice(`/v1/${kind}/`.length));
        const payload = unpackMessage(new Uint8Array(await readBody(request))) as {
          items: Array<{ id?: string; text: string }>;
        };
        if (kind === "encode") {
          const encoded = packMessage({
            model,
            items: payload.items.map((item) => ({
              ...(item.id === undefined ? {} : { id: item.id }),
              dense: { values: Float32Array.of(1, 0) },
            })),
          });
          return send(200, Buffer.from(encoded), "application/msgpack");
        }
        const scored = packMessage({
          model,
          scores: payload.items.map((item, index) => ({ item_id: item.id, score: 0.9 - index * 0.01, rank: index })),
        });
        return send(200, Buffer.from(scored), "application/msgpack");
      }
      return send(404, { code: "NOT_FOUND" });
    } catch (error) {
      send(500, { code: String(error) });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, sieRequests, fixEvents);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function withInMemoryMcp(
  envOverrides: Record<string, string | undefined>,
  run: (client: Client) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "catizen-hosted-sie-"));
  const env: Record<string, string | undefined> = {
    CATIZEN_FIX_DB: join(dir, "fixes.sqlite3"),
    CATIZEN_API_URL: undefined,
    CATIZEN_API_TOKEN: undefined,
    CATIZEN_NO_AUTH_FILE: "1",
    SIE_BASE_URL: undefined,
    SIE_API_KEY: undefined,
    SIE_EMBED_MODEL: undefined,
    SIE_EXTRACT_MODEL: undefined,
    SIE_RERANK_MODEL: undefined,
    CATIZEN_SIE_RERANK: undefined,
    ...envOverrides,
  };
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const server = new McpServer({ name: "catizen-hosted-sie-test", version: "0.1.0" }, { instructions: fixInstructions });
  const closeTools = registerFixTools(server);
  server.server.onclose = closeTools;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "catizen-hosted-sie-test-client", version: "1.0.0" });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await run(client);
  } finally {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("resolveHostedSieEnvironment is inert when no hosted or explicit SIE settings exist", () => {
  const env = { PATH: "/usr/bin" };
  const resolved = resolveHostedSieEnvironment(env);
  assert.equal(resolved.hostedProxy, false);
  assert.equal(resolved.env, env);
  assert.equal(resolved.proxyBaseUrl, undefined);
});

test("resolveHostedSieEnvironment routes through the hosted proxy when only the API URL and token are set", () => {
  const env = { CATIZEN_API_URL: "https://catizen.example.test/", CATIZEN_API_TOKEN: token };
  const resolved = resolveHostedSieEnvironment(env);
  assert.equal(resolved.hostedProxy, true);
  assert.equal(resolved.proxyBaseUrl, "https://catizen.example.test/api/v1/sie");
  assert.equal(resolved.embedModel, embedModel);
  assert.equal(resolved.rerankModel, rerankModel);
  assert.equal(resolved.env.SIE_BASE_URL, "https://catizen.example.test/api/v1/sie");
  assert.equal(resolved.env.SIE_API_KEY, token);
  assert.equal(resolved.env.SIE_EMBED_MODEL, embedModel);
  assert.equal(resolved.env.SIE_RERANK_MODEL, rerankModel);
  assert.equal(resolved.env.SIE_EXTRACT_MODEL, "urchade/gliner_multi-v2.1");
  assert.equal(resolved.env.CATIZEN_API_TOKEN, token);
});

test("resolveHostedSieEnvironment honors explicit SIE model overrides on the hosted proxy", () => {
  const resolved = resolveHostedSieEnvironment({
    CATIZEN_API_URL: "https://catizen.example.test",
    CATIZEN_API_TOKEN: token,
    SIE_EMBED_MODEL: " custom/embed ",
    SIE_RERANK_MODEL: "custom/rerank",
  });
  assert.equal(resolved.hostedProxy, true);
  assert.equal(resolved.embedModel, "custom/embed");
  assert.equal(resolved.rerankModel, "custom/rerank");
  assert.equal(resolved.env.SIE_RERANK_MODEL, "custom/rerank");
});

test("resolveHostedSieEnvironment gives explicit SIE_BASE_URL or SIE_API_KEY precedence over the hosted proxy", () => {
  const withBaseUrl = {
    CATIZEN_API_URL: "https://catizen.example.test",
    CATIZEN_API_TOKEN: token,
    SIE_BASE_URL: "http://127.0.0.1:8080",
    SIE_EMBED_MODEL: " local/embed ",
    SIE_RERANK_MODEL: "local/rerank",
  };
  const local = resolveHostedSieEnvironment(withBaseUrl);
  assert.equal(local.hostedProxy, false);
  assert.equal(local.env, withBaseUrl);
  assert.equal(local.embedModel, "local/embed");
  assert.equal(local.rerankModel, "local/rerank");

  const withKey = resolveHostedSieEnvironment({ CATIZEN_API_URL: "https://catizen.example.test", CATIZEN_API_TOKEN: token, SIE_API_KEY: "sie-key" });
  assert.equal(withKey.hostedProxy, false);
  assert.equal(withKey.proxyBaseUrl, undefined);
});

test("resolveHostedSieEnvironment disables reranking with SIE_RERANK_MODEL=none or CATIZEN_SIE_RERANK=0", () => {
  const base = { CATIZEN_API_URL: "https://catizen.example.test", CATIZEN_API_TOKEN: token };
  const byModel = resolveHostedSieEnvironment({ ...base, SIE_RERANK_MODEL: " NONE " });
  assert.equal(byModel.hostedProxy, true);
  assert.equal(byModel.rerankModel, undefined);
  assert.equal("SIE_RERANK_MODEL" in byModel.env, false);

  const byFlag = resolveHostedSieEnvironment({ ...base, CATIZEN_SIE_RERANK: "0" });
  assert.equal(byFlag.hostedProxy, true);
  assert.equal(byFlag.rerankModel, undefined);
  assert.equal("SIE_RERANK_MODEL" in byFlag.env, false);
});

test("resolveHostedSieEnvironment ignores incomplete or invalid hosted settings without throwing", () => {
  assert.equal(resolveHostedSieEnvironment({ CATIZEN_API_URL: "https://catizen.example.test" }).hostedProxy, false);
  assert.equal(resolveHostedSieEnvironment({ CATIZEN_API_TOKEN: token }).hostedProxy, false);
  assert.equal(resolveHostedSieEnvironment({ CATIZEN_API_URL: "not a url", CATIZEN_API_TOKEN: token }).hostedProxy, false);
  // Non-loopback plaintext HTTP would leak the bearer token, so fix sync refuses it and so does the proxy route.
  assert.equal(resolveHostedSieEnvironment({ CATIZEN_API_URL: "http://catizen.example.test", CATIZEN_API_TOKEN: token }).hostedProxy, false);
});

test("search_fixes uses the hosted SIE proxy with only CATIZEN_API_URL and CATIZEN_API_TOKEN set", async () => {
  await withHostedApi(async (baseUrl, sieRequests, fixEvents) => {
    await withInMemoryMcp({ CATIZEN_API_URL: baseUrl, CATIZEN_API_TOKEN: token, CATIZEN_RERANK_MODE: "always" }, async (client) => {
      const saved = await client.callTool({ name: "save_fix", arguments: fix });
      const savedBody = saved.structuredContent as { id: string; status: string };
      assert.equal(savedBody.status, "SAVED");

      const found = await client.callTool({
        name: "search_fixes",
        arguments: { symptom: "A retry caused the same resolution to be stored more than once.", context: "Client retried after a dropped connection." },
      });
      assert.notEqual(found.isError, true);
      const body = found.structuredContent as {
        status: string;
        candidates: Array<{ id: string; rerankScore: number | null }>;
        search: { reranked: boolean; rerankModel?: string };
      };
      assert.equal(body.status, "CANDIDATES");
      assert.equal(body.candidates[0]?.id, savedBody.id);
      assert.equal(body.search.reranked, true);
      assert.ok((body.candidates[0]?.rerankScore ?? 0) >= 0.5);
    });

    const encodes = sieRequests.filter((request) => request.kind === "encode");
    const scores = sieRequests.filter((request) => request.kind === "score");
    assert.ok(encodes.length > 0, "expected encode requests through the hosted proxy");
    assert.ok(scores.length > 0, "expected a score request through the hosted proxy");
    assert.equal(sieRequests.every((request) => request.authorization === `Bearer ${token}`), true);
    assert.ok(encodes.every((request) => request.path === `/api/v1/sie/v1/encode/${encodeURIComponent(embedModel)}`));
    assert.ok(scores.every((request) => request.path === `/api/v1/sie/v1/score/${encodeURIComponent(rerankModel)}`));
    assert.equal(fixEvents.length, 1, "the saved fix was synced through the fix feed");
  });
});

test("search_fixes skips reranking when the hosted reranker is opted out", async () => {
  await withHostedApi(async (baseUrl, sieRequests) => {
    await withInMemoryMcp({ CATIZEN_API_URL: baseUrl, CATIZEN_API_TOKEN: token, SIE_RERANK_MODEL: "none" }, async (client) => {
      await client.callTool({ name: "save_fix", arguments: fix });
      const found = await client.callTool({ name: "search_fixes", arguments: { symptom: "A retry caused the same resolution to be stored more than once." } });
      const body = found.structuredContent as { status: string; search: { reranked: boolean } };
      assert.equal(body.status, "CANDIDATES");
      assert.equal(body.search.reranked, false);
    });
    assert.equal(sieRequests.some((request) => request.kind === "score"), false);
    assert.ok(sieRequests.some((request) => request.kind === "encode"));
  });
});

test("search_fixes reports SIE_CONFIGURATION_REQUIRED when neither hosted nor explicit SIE settings exist", async () => {
  await withInMemoryMcp({ CATIZEN_RERANK_MODE: undefined }, async (client) => {
    const saved = await client.callTool({ name: "save_fix", arguments: fix });
    assert.equal((saved.structuredContent as { status: string }).status, "SAVED");
    const found = await client.callTool({ name: "search_fixes", arguments: { symptom: "A retry caused the same resolution to be stored more than once." } });
    assert.equal(found.isError, true);
    assert.equal((found.structuredContent as { status: string; code: string }).status, "SEARCH_UNAVAILABLE");
    assert.equal((found.structuredContent as { code: string }).code, "SIE_CONFIGURATION_REQUIRED");
  });
});
