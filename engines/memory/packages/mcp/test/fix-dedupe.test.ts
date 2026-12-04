import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { packMessage, unpackMessage } from "@superlinked/sie-sdk";
import { compareKnownResolutions } from "../src/fix-mechanism.ts";
import { fixDocument } from "../src/fix-search.ts";
import { fixInstructions, registerFixTools } from "../src/fix-tools.ts";

const serverEntry = fileURLToPath(new URL("../src/server.ts", import.meta.url));

const swrBase = {
  title: "Coalesce stale-while-revalidate background refresh",
  symptom: "Repeated stale reads invoke duplicate background loader refreshes instead of coalescing the pending refresh.",
  context: "In-memory SWR cache with cold-load promise tracking",
  rootCause: "Cold loads tracked in-flight promises, but background refresh calls did not.",
  resolution: "Track each in-flight refresh in a per-key map and remove the entry in finally when it settles.",
  verification: { check: "Concurrent stale reads invoke loader once", outcome: "passed" as const },
};

const flagStoreEquivalent = {
  title: "Deduplicate FlagStore background reloads",
  symptom: "During the FlagStore grace window, each concurrent call triggers another background snapshot fetch.",
  context: "Feature-flag client with stale grace window",
  rootCause: "Grace-window background reloads were not deduplicated per environment.",
  resolution: "Keep the pending reload in a per-environment map and delete its entry on completion if it still matches.",
  verification: { check: "Concurrent grace-window reads trigger one reload", outcome: "passed" as const },
};

async function withInMemoryMcp(
  envOverrides: Record<string, string | undefined>,
  run: (client: Client) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "catizen-fix-dedupe-mem-"));
  const prevEnv = new Map<string, string | undefined>();
  const env: Record<string, string | undefined> = {
    CATIZEN_FIX_DB: join(dir, "fixes.sqlite3"),
    CATIZEN_API_URL: undefined,
    CATIZEN_API_TOKEN: undefined,
    SIE_BASE_URL: undefined,
    SIE_API_KEY: undefined,
    SIE_EMBED_MODEL: undefined,
    SIE_RERANK_MODEL: undefined,
    SIE_MAX_ATTEMPTS: undefined,
    ...envOverrides,
  };
  for (const [key, value] of Object.entries(env)) {
    prevEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const server = new McpServer({ name: "catizen-test", version: "0.1.0" }, { instructions: fixInstructions });
  const closeTools = registerFixTools(server);
  server.server.onclose = closeTools;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "catizen-dedupe-test", version: "1.0.0" });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await run(client);
  } finally {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    for (const [key, value] of prevEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withFakeLoopbackSie(
  vectorsByText: ReadonlyMap<string, Float32Array>,
  run: (baseUrl: string, requests: Array<{ texts: string[]; isQuery?: boolean }>) => Promise<void>,
) {
  const requests: Array<{ texts: string[]; isQuery?: boolean }> = [];
  const readBody = (req: IncomingMessage) =>
    new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });

  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (req.method !== "POST" || !req.url?.startsWith("/v1/encode/")) {
        res.writeHead(404).end();
        return;
      }
      const model = decodeURIComponent(req.url.slice("/v1/encode/".length));
      const payload = unpackMessage(new Uint8Array(await readBody(req))) as {
        items: Array<{ id?: string; text: string }>;
        params?: { options?: { is_query?: boolean } };
      };
      requests.push({
        texts: payload.items.map((item) => item.text),
        isQuery: payload.params?.options?.is_query,
      });
      const encoded = packMessage({
        model,
        items: payload.items.map((item) => ({
          ...(item.id === undefined ? {} : { id: item.id }),
          dense: { values: vectorsByText.get(item.text) ?? Float32Array.of(0, 1) },
        })),
      });
      res.writeHead(200, { "content-type": "application/msgpack" });
      res.end(Buffer.from(encoded));
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = httpServer.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, requests);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
}

test("compareKnownResolutions treats old SWR and FlagStore adaptations as equivalent", () => {
  assert.equal(compareKnownResolutions(swrBase, flagStoreEquivalent), "equivalent");
  assert.equal(compareKnownResolutions(flagStoreEquivalent, swrBase), "equivalent");

  // Works when `background` appears only in rootCause and whitespace differs
  const backgroundInRootCause = {
    symptom: "Repeated stale reads trigger multiple loader calls instead of sharing one.",
    rootCause: "Concurrent callers each started a background reload.",
    resolution: "  Keep the unsettled reload in a per-tenant registry \n and delete it when the promise settles. ",
  };
  assert.equal(compareKnownResolutions(swrBase, backgroundInRootCause), "equivalent");
});

test("compareKnownResolutions marks deadline/abort/stale/invalidation/backoff/retry/throttle/limit safeguards distinct", () => {
  const safeguardResolutions: Array<[label: string, resolution: string]> = [
    ["deadlines", "Track each in-flight refresh in a per-key map with a request deadline and remove it in finally."],
    ["timeout", "Track each in-flight refresh in a per-key map with a 500ms timeout and remove it in finally."],
    ["abort", "Track each in-flight refresh in a per-key map, abort stale work via AbortController, and remove it in finally."],
    ["cancel", "Track each in-flight refresh in a per-key map, cancel superseded refreshes, and remove it in finally."],
    ["stale results (discard)", "Track each in-flight refresh in a per-key map, discard stale results from earlier epochs, and remove it in finally."],
    ["stale results (generation)", "Track each in-flight refresh in a per-key map with generation checks and remove it in finally."],
    ["invalidation", "Track each in-flight refresh in a per-key map, clear it on invalidation, and remove it in finally."],
    ["expiration", "Track each in-flight refresh in a per-key map, skip expired entries, and remove it in finally."],
    ["backoff", "Track each in-flight refresh in a per-key map with exponential backoff after failures and remove it in finally."],
    ["retry automatically", "Track each in-flight refresh in a per-key map, retry automatically once on failure, and remove it in finally."],
    ["bounded retries", "Track each in-flight refresh in a per-key map with bounded retries and remove it in finally."],
    ["retries up to", "Track each in-flight refresh in a per-key map that retries up to 3 times and remove it in finally."],
    ["retry after", "Track each in-flight refresh in a per-key map, retry after a brief delay, and remove it in finally."],
    ["throttle", "Track each in-flight refresh in a per-key map, throttle consecutive refreshes, and remove it in finally."],
    ["rate limits", "Track each in-flight refresh in a per-key map with per-key rate limiting and remove it in finally."],
    ["jitter", "Track each in-flight refresh in a per-key map with exponential backoff and jitter, then remove it in finally."],
    ["idempotency key", "Track each in-flight refresh in a per-key map with an idempotency key and remove it in finally."],
    ["transaction isolation", "Track each in-flight refresh in a per-key map under transaction isolation and remove it in finally."],
    ["advisory lock", "Track each in-flight refresh in a per-key map under an advisory lock and remove it in finally."],
    ["bounded LRU", "Track each in-flight refresh in a per-key bounded LRU map and remove it in finally."],
    ["TTL eviction", "Track each in-flight refresh in a per-key map with TTL eviction and remove it in finally."],
  ];

  for (const [label, resolution] of safeguardResolutions) {
    const enhanced = { ...flagStoreEquivalent, resolution };
    assert.equal(
      compareKnownResolutions(swrBase, enhanced),
      "distinct",
      `expected plain vs ${label} to be distinct`,
    );
    assert.equal(
      compareKnownResolutions(enhanced, swrBase),
      "distinct",
      `expected ${label} vs plain to be distinct (ordering)`,
    );
  }

  for (const safeguard of ["rate-limit calls", "set a concurrency limit", "enforce refresh limits", "limit concurrent refreshes",
    "drop stale results", "ignore late results", "reject obsolete responses", "back-off after errors",
    "retry failed refreshes", "allow max 3 retries"]) {
    const enhanced = { ...flagStoreEquivalent, resolution: `${flagStoreEquivalent.resolution} Also ${safeguard}.` };
    assert.equal(compareKnownResolutions(swrBase, enhanced), "distinct", safeguard);
    assert.equal(compareKnownResolutions(enhanced, swrBase), "distinct", safeguard);
  }
});

test("compareKnownResolutions handles different timeout values, ordering, exact enhanced match, and unrelated failure/remedy", () => {
  const timeout500 = {
    ...swrBase,
    resolution: "Track each in-flight refresh in a per-key map with a 500ms timeout and remove it in finally.",
  };
  const timeout5000 = {
    ...flagStoreEquivalent,
    resolution: "Track each in-flight refresh in a per-key map with a 5000ms timeout and remove it in finally.",
  };
  assert.equal(compareKnownResolutions(timeout500, timeout5000), "distinct");
  assert.equal(compareKnownResolutions(timeout5000, timeout500), "distinct");

  // Exact enhanced resolution (differing only in whitespace) is equivalent
  const exactEnhancedWhitespace = {
    ...flagStoreEquivalent,
    resolution: "  Track each in-flight refresh in a per-key map with a 500ms timeout\n  and remove it in finally. ",
  };
  assert.equal(compareKnownResolutions(timeout500, exactEnhancedWhitespace), "equivalent");

  // Unrelated failure mechanism (obsolete completion / non-async / missing background) -> undefined
  assert.equal(
    compareKnownResolutions(swrBase, {
      symptom: "After a cache key is invalidated, the original pending request completes and overwrites fresh state.",
      resolution: flagStoreEquivalent.resolution,
    }),
    undefined,
  );
  assert.equal(
    compareKnownResolutions(swrBase, {
      symptom: "Repeated foreground clicks trigger duplicate requests.",
      resolution: flagStoreEquivalent.resolution,
    }),
    undefined,
  );

  // Unrelated remedy (no per-key map + in-flight + settle) -> undefined
  assert.equal(
    compareKnownResolutions(swrBase, {
      ...flagStoreEquivalent,
      resolution: "Schedule a single periodic timer to refresh all keys instead of refreshing during reads.",
    }),
    undefined,
  );
});

test("in-memory MCP save deduplicates equivalents, allows improvements in either order, and blocks exact enhanced duplicates", async () => {
  // Plain first -> equivalent blocked -> enhanced allowed -> exact enhanced blocked -> different timeout allowed
  await withInMemoryMcp({}, async (client) => {
    const first = await client.callTool({ name: "save_fix", arguments: swrBase });
    assert.equal(first.isError, false);
    const firstBody = first.structuredContent as { id: string; status: string; semanticDedupe?: string };
    assert.equal(firstBody.status, "SAVED");
    assert.equal(firstBody.semanticDedupe, "UNAVAILABLE");

    const equivalent = await client.callTool({ name: "save_fix", arguments: flagStoreEquivalent });
    assert.equal(equivalent.isError, false);
    assert.deepEqual(equivalent.structuredContent, {
      status: "SIMILAR_EXISTS",
      existingId: firstBody.id,
      match: "mechanism_and_resolution",
    });

    const enhanced500 = {
      ...flagStoreEquivalent,
      resolution: "Keep the pending reload in a per-environment map with a 500ms timeout and delete its entry when it settles.",
    };
    const saved500 = await client.callTool({ name: "save_fix", arguments: enhanced500 });
    assert.equal(saved500.isError, false);
    const saved500Body = saved500.structuredContent as { id: string; status: string };
    assert.equal(saved500Body.status, "SAVED");

    const exactEnhancedClone = {
      ...swrBase,
      title: "Different title for identical enhanced resolution",
      context: "Different cache adapter",
      resolution: "  Keep the pending reload in a per-environment map with a 500ms timeout\n  and delete its entry when it settles. ",
    };
    const blockedExactEnhanced = await client.callTool({ name: "save_fix", arguments: exactEnhancedClone });
    assert.deepEqual(blockedExactEnhanced.structuredContent, {
      status: "SIMILAR_EXISTS",
      existingId: saved500Body.id,
      match: "mechanism_and_resolution",
    });

    const enhanced5000 = {
      ...flagStoreEquivalent,
      title: "Deduplicate FlagStore background reloads with 5s timeout",
      resolution: "Keep the pending reload in a per-environment map with a 5000ms timeout and delete its entry when it settles.",
    };
    const saved5000 = await client.callTool({ name: "save_fix", arguments: enhanced5000 });
    assert.equal((saved5000.structuredContent as { status: string }).status, "SAVED");
  });

  // Reverse ordering: enhanced first -> plain second is also allowed
  await withInMemoryMcp({}, async (client) => {
    const enhancedFirst = {
      ...swrBase,
      resolution: "Track each in-flight refresh in a per-key map, discard stale results after invalidation, and remove it in finally.",
    };
    assert.equal(
      ((await client.callTool({ name: "save_fix", arguments: enhancedFirst })).structuredContent as { status: string }).status,
      "SAVED",
    );
    assert.equal(
      ((await client.callTool({ name: "save_fix", arguments: flagStoreEquivalent })).structuredContent as { status: string }).status,
      "SAVED",
    );
  });
});

test("in-memory MCP save with fake loopback SIE allows high-cosine improvements and handles supersedesId", async () => {
  const improvedFlagStore = {
    ...flagStoreEquivalent,
    title: "Deduplicate FlagStore background reloads with abort and timeout",
    resolution: "Keep the pending reload in a per-environment map with a 500ms timeout, abort superseded requests, discard stale results, and delete its entry in finally.",
  };
  const ordinaryA = {
    title: "Reject pre-aborted queued task",
    symptom: "Passing an already-aborted AbortSignal leaves the queued promise pending forever.",
    context: "Async worker queue A",
    resolution: "Check signal.aborted synchronously before pushing onto the queue.",
    verification: { check: "Pre-aborted task rejects immediately", outcome: "passed" as const },
  };
  const ordinaryB = {
    title: "Fail fast when AbortSignal is already aborted",
    symptom: "Enqueuing a task with an already-aborted signal leaves the caller waiting forever.",
    context: "Async worker queue B",
    resolution: "Return a rejected promise immediately when signal.aborted is true before enqueueing.",
    verification: { check: "Cancelled enqueue rejects synchronously", outcome: "passed" as const },
  };

  // High cosine >= 0.99 between SWR/FlagStore variants, and high cosine between ordinaryA and ordinaryB,
  // orthogonal [0, 1] between refresh-coalescing fixes and ordinary queue fixes.
  const vectors = new Map<string, Float32Array>([
    [fixDocument(swrBase), Float32Array.of(1, 0)],
    [fixDocument(flagStoreEquivalent), Float32Array.of(0.995, Math.sqrt(1 - 0.995 ** 2))],
    [fixDocument(improvedFlagStore), Float32Array.of(0.996, Math.sqrt(1 - 0.996 ** 2))],
    [fixDocument(ordinaryA), Float32Array.of(0, 1)],
    [fixDocument(ordinaryB), Float32Array.of(Math.sqrt(1 - 0.99 ** 2), 0.99)],
  ]);

  await withFakeLoopbackSie(vectors, async (baseUrl, encodeRequests) => {
    await withInMemoryMcp(
      {
        SIE_BASE_URL: baseUrl,
        SIE_EMBED_MODEL: "test-embed",
        SIE_MAX_ATTEMPTS: "1",
      },
      async (client) => {
        const savedSwr = await client.callTool({ name: "save_fix", arguments: swrBase });
        const swrBody = savedSwr.structuredContent as { id: string; status: string; semanticDedupe?: string };
        assert.equal(swrBody.status, "SAVED");
        assert.equal(swrBody.semanticDedupe, undefined);

        // Equivalent adaptation is blocked with both mechanism_and_resolution and cosine similarity
        const dupEq = await client.callTool({ name: "save_fix", arguments: flagStoreEquivalent });
        const dupEqBody = dupEq.structuredContent as {
          status: string;
          existingId: string;
          match?: string;
          similarity?: number;
        };
        assert.equal(dupEqBody.status, "SIMILAR_EXISTS");
        assert.equal(dupEqBody.existingId, swrBody.id);
        assert.equal(dupEqBody.match, "mechanism_and_resolution");
        assert.ok((dupEqBody.similarity ?? 0) >= 0.99);

        // Improved resolution is ALLOWED even with cosine >= 0.99 and without supersedesId
        const savedImproved = await client.callTool({ name: "save_fix", arguments: improvedFlagStore });
        const improvedBody = savedImproved.structuredContent as { id: string; status: string; semanticDedupe?: string };
        assert.equal(improvedBody.status, "SAVED");
        assert.equal(improvedBody.semanticDedupe, undefined);

        // Ordinary high-cosine fix without supersedesId is blocked by semantic dedupe
        const savedOrdA = await client.callTool({ name: "save_fix", arguments: ordinaryA });
        const ordABody = savedOrdA.structuredContent as { id: string; status: string };
        assert.equal(ordABody.status, "SAVED");

        const blockedOrdB = await client.callTool({ name: "save_fix", arguments: ordinaryB });
        const blockedOrdBBody = blockedOrdB.structuredContent as {
          status: string;
          existingId: string;
          match?: string;
          similarity?: number;
        };
        assert.equal(blockedOrdBBody.status, "SIMILAR_EXISTS");
        assert.equal(blockedOrdBBody.existingId, ordABody.id);
        assert.equal(blockedOrdBBody.match, undefined);
        assert.ok((blockedOrdBBody.similarity ?? 0) >= 0.99);

        // Non-existent supersedesId fails with NOT_FOUND
        const missingSupersedes = `sha256:${"0".repeat(64)}`;
        const notFound = await client.callTool({
          name: "save_fix",
          arguments: { ...ordinaryB, supersedesId: missingSupersedes },
        });
        assert.equal(notFound.isError, true);
        assert.deepEqual(notFound.structuredContent, { status: "NOT_FOUND", id: missingSupersedes });

        // Valid supersedesId bypasses dedupe against the superseded fix without retiring it
        const supersededSave = await client.callTool({
          name: "save_fix",
          arguments: { ...ordinaryB, supersedesId: ordABody.id },
        });
        assert.equal(supersededSave.isError, false);
        assert.equal((supersededSave.structuredContent as { status: string }).status, "SAVED");
        const invalidRetry = await client.callTool({
          name: "save_fix", arguments: { ...ordinaryB, supersedesId: missingSupersedes },
        });
        assert.equal(invalidRetry.isError, true);
        assert.deepEqual(invalidRetry.structuredContent, { status: "NOT_FOUND", id: missingSupersedes });

        // Equivalent refresh-coalescing fix can also be explicitly saved via supersedesId
        const supersededRefresh = await client.callTool({
          name: "save_fix",
          arguments: { ...flagStoreEquivalent, supersedesId: swrBody.id },
        });
        assert.equal(supersededRefresh.isError, false);
        assert.equal((supersededRefresh.structuredContent as { status: string }).status, "SAVED");

        const listed = await client.callTool({ name: "list_fixes", arguments: {} });
        const { fixes } = listed.structuredContent as { fixes: Array<{ id: string }> };
        assert.ok(fixes.some((f) => f.id === ordABody.id));
        assert.ok(fixes.some((f) => f.id === swrBody.id));
        assert.equal(fixes.length, 5);
        assert.ok(encodeRequests.length > 0);
      },
    );
  });
});

test("stdio MCP save enforces dedupe and report_fix_outcome rejects nil/invalid UUIDs and normalizes uppercase UUIDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catizen-fix-dedupe-stdio-"));
  const client = new Client({ name: "catizen-dedupe-stdio-test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: {
      CATIZEN_FIX_DB: join(dir, "fixes.sqlite3"),
      SIE_BASE_URL: "",
      SIE_API_KEY: "",
      CATIZEN_API_URL: "",
      CATIZEN_API_TOKEN: "",
    },
  }));

  try {
    const saved = await client.callTool({ name: "save_fix", arguments: swrBase });
    const { id, status } = saved.structuredContent as { id: string; status: string };
    assert.equal(status, "SAVED");

    const blocked = await client.callTool({ name: "save_fix", arguments: flagStoreEquivalent });
    assert.deepEqual(blocked.structuredContent, {
      status: "SIMILAR_EXISTS",
      existingId: id,
      match: "mechanism_and_resolution",
    });

    const invalidOutcomeIds = [
      "00000000-0000-0000-0000-000000000000", // nil UUID
      "ffffffff-ffff-ffff-ffff-ffffffffffff", // max UUID (invalid version/variant)
      "not-a-uuid",
      "0192aa00-1bee-0308-97ca-e87655003581", // version 0
      "0192aa00-1bee-4308-07ca-e87655003581", // variant 0
    ];
    for (const badId of invalidOutcomeIds) {
      const res = await client.callTool({
        name: "report_fix_outcome",
        arguments: { id, outcome: "helped", outcomeId: badId },
      });
      assert.equal(res.isError, true, `expected ${badId} to be rejected`);
    }

    const upperUuid = "0192AA00-1BEE-4308-97CA-E87655003581";
    const lowerUuid = upperUuid.toLowerCase();

    const firstOutcome = await client.callTool({
      name: "report_fix_outcome",
      arguments: { id, outcome: "helped", outcomeId: upperUuid },
    });
    assert.equal(firstOutcome.isError, false);
    assert.deepEqual(firstOutcome.structuredContent, { status: "RECORDED", id });

    // Retrying with the lowercase form hits the same normalized eventId -> ALREADY_RECORDED
    const retryLower = await client.callTool({
      name: "report_fix_outcome",
      arguments: { id, outcome: "helped", outcomeId: lowerUuid },
    });
    assert.equal(retryLower.isError, false);
    assert.deepEqual(retryLower.structuredContent, { status: "ALREADY_RECORDED", id });

    const listed = await client.callTool({ name: "list_fixes", arguments: {} });
    const { fixes } = listed.structuredContent as { fixes: Array<{ id: string; helpedCount?: number }> };
    assert.equal(fixes.length, 1);
    assert.equal(fixes[0]?.helpedCount, 1);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
