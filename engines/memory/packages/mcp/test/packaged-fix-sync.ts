import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { openFixStore, type FixInput, type SavedFix } from "../src/fix-store.ts";
import { configureFixSync } from "../src/fix-sync.ts";

type FixList = {
  total: number;
  fixes: SavedFix[];
  sync: string;
  syncRejections?: { count: number; events: object[] };
};

export async function verifyPackagedFixSync(api: string, writer: string, reviewer: string, outsider: string) {
  const directory = await mkdtemp(join(tmpdir(), "catizen-packaged-fixes-"));
  const installed = process.env.CATIZEN_TEST_MCP_BIN;
  const source = fileURLToPath(new URL("../../cli/src/cli.ts", import.meta.url));
  const sie = process.env.CATIZEN_TEST_SIE_URL ?? "";
  const clients: Client[] = [];
  const nil = "00000000-0000-0000-0000-000000000000";
  const original: FixInput = {
    title: "Coalesce SWR background refreshes per key",
    symptom: "Overlapping stale reads start duplicate background refresh requests.",
    context: "Stale-while-revalidate cache",
    resolution: "Track each in-flight refresh in a per-key map and release it in finally.",
    verification: { check: "Concurrent reads run one loader", outcome: "passed" },
  };
  const equivalent = {
    ...original,
    title: "Share FlagStore background reloads",
    symptom: "Every read during the grace window starts a background fetch instead of sharing the pending request.",
    context: "Feature-flag snapshot cache",
    resolution: "Keep the pending reload in a per-environment map and delete its entry when the promise settles.",
  };
  const improved = {
    ...equivalent,
    title: "Recover FlagStore reloads after a deadline",
    resolution: equivalent.resolution + " Add a 15-second deadline, abort stuck requests, and discard late results.",
  };
  const envFor = (role: string, token: string) => ({
    CATIZEN_FIX_DB: join(directory, role),
    CATIZEN_API_URL: api,
    CATIZEN_API_TOKEN: token,
    SIE_BASE_URL: sie,
    SIE_API_KEY: "",
    SIE_EMBED_MODEL: sie ? "sentence-transformers/all-MiniLM-L6-v2" : "",
    SIE_RERANK_MODEL: sie ? "cross-encoder/ms-marco-MiniLM-L-6-v2" : "",
  });

  async function connect(role: string, token: string) {
    const client = new Client({ name: `catizen-fix-e2e-${role}`, version: "1.0.0" });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: installed ?? process.execPath,
      args: installed ? ["mcp"] : [source, "mcp"],
      env: envFor(role, token),
    }));
    return async <T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}) => {
      const reply = await client.callTool({ name, arguments: args });
      assert.equal(reply.isError, false, JSON.stringify(reply.content));
      assert.ok(reply.structuredContent, JSON.stringify(reply.content));
      return reply.structuredContent as T;
    };
  }

  try {
    const legacyEnv = envFor("writer", writer);
    const config = configureFixSync(legacyEnv);
    assert.ok(config);
    const legacy = openFixStore(`${legacyEnv.CATIZEN_FIX_DB}.team-${config.namespace}`, true);
    let originalId: string;
    try {
      ({ id: originalId } = legacy.save(original));
      assert.equal(legacy.mutate({ type: "outcome", id: originalId, outcome: "helped" }, nil), "RECORDED");
      assert.equal(legacy.mutate({ type: "outcome", id: originalId, outcome: "failed" }), "RECORDED");
    } finally {
      legacy.close();
    }

    const a = await connect("writer", writer);
    const b = await connect("reviewer", reviewer);
    const c = await connect("outsider", outsider);
    const recovered = await a<FixList>("list_fixes");
    assert.equal(recovered.sync, "REJECTED");
    assert.deepEqual(recovered.syncRejections, {
      count: 1, events: [{ eventId: nil, id: originalId, type: "outcome", status: 422, code: "INVALID_FIX_EVENT" }],
    });
    assert.equal(recovered.fixes[0]?.helpedCount, undefined);
    assert.equal(recovered.fixes[0]?.failedCount, 1);
    const peer = await b<FixList>("list_fixes");
    assert.equal(peer.sync, "UP_TO_DATE");
    assert.deepEqual(peer.fixes, recovered.fixes);

    const invalid = await clients[0]!.callTool({
      name: "report_fix_outcome", arguments: { id: originalId, outcome: "helped", outcomeId: nil },
    });
    assert.equal(invalid.isError, true);
    const newId = randomUUID();
    const feedback = { id: originalId, outcome: "helped", outcomeId: newId.toUpperCase() };
    assert.equal((await a("report_fix_outcome", feedback)).status, "RECORDED");
    assert.equal((await a("report_fix_outcome", { ...feedback, outcomeId: newId })).status, "ALREADY_RECORDED");
    const synced = await a<FixList>("list_fixes");
    assert.equal(synced.fixes[0]?.helpedCount, 1);
    assert.equal(synced.syncRejections?.count, 1);

    const duplicate = await b("save_fix", equivalent);
    assert.equal(duplicate.status, "SIMILAR_EXISTS");
    assert.equal(duplicate.existingId, originalId);
    const enhanced = await b("save_fix", improved);
    assert.equal(enhanced.status, "SAVED");
    assert.notEqual(enhanced.id, originalId);
    const repeat = await b("save_fix", { ...improved, context: "A different feature flag cache" });
    assert.equal(repeat.status, "SIMILAR_EXISTS");
    assert.equal(repeat.existingId, enhanced.id);

    const shared = await b<FixList>("list_fixes");
    assert.equal(shared.sync, "UP_TO_DATE");
    assert.equal(shared.total, 2);
    assert.equal(shared.fixes.find(fix => fix.id === originalId)?.helpedCount, 1);
    assert.equal(shared.fixes.find(fix => fix.id === enhanced.id)?.resolution, improved.resolution);
    const other = await c<FixList>("list_fixes");
    assert.ok(other.fixes.every(fix => fix.id !== originalId && fix.id !== enhanced.id));

    const feed = await fetch(`${api}/api/v1/fixes`, { headers: { authorization: `Bearer ${writer}` } });
    assert.equal(feed.status, 200);
    const { nextCursor, items } = await feed.json() as { nextCursor: string; items: { eventId: string; type: string }[] };
    assert.equal(nextCursor, "4");
    assert.deepEqual(items.map(item => item.type), ["save", "outcome", "outcome", "save"]);
    assert.ok(items.some(item => item.eventId === newId));
    assert.ok(items.every(item => item.eventId !== nil));
    if (sie) {
      const match = await b<{ status: string; candidates: SavedFix[] }>("search_fixes", { symptom: improved.symptom, context: improved.context });
      assert.equal(match.status, "CANDIDATES");
      assert.ok(match.candidates.some(item => item.id === enhanced.id));
      const control = await a<{ status: string; candidates: SavedFix[]; sync: string; syncRejections: FixList["syncRejections"] }>("search_fixes", {
        symptom: "A pending cold load completes after invalidation and repopulates the cache with the old value.",
        context: "Stale-while-revalidate cache",
      });
      assert.equal(control.status, "NO_MATCH");
      assert.deepEqual(control.candidates, []);
      assert.equal(control.sync, "REJECTED");
      assert.deepEqual(control.syncRejections, recovered.syncRejections);
    }
    console.log(installed ? "Packaged recovery and deduplication verified" : "MCP recovery and deduplication verified");
  } finally {
    await Promise.all(clients.map(client => client.close().catch(() => undefined)));
    await rm(directory, { recursive: true, force: true });
  }
}
