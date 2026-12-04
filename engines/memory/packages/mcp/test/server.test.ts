import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

test("client discovers and inspects the queued cancellation vaccine through stdio", async () => {
  const manifest = fileURLToPath(new URL("../../../fixtures/cases/p-queue-241-queued-abort/vaccine.json", import.meta.url));
  const executable = fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const client = new Client({ name: "catizen-stdio-test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [executable],
    env: { CATIZEN_MCP_MANIFESTS: JSON.stringify([manifest]), CATIZEN_MCP_ALL_TOOLS: "1" },
  }));
  try {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map(({ name }) => name).sort(), [
      "check_protected_changes", "discover_failures", "discover_vaccines", "immunity_graph", "inspect_vaccine", "list_fixes", "preflight_change", "prepare_repair",
      "read_check_evidence", "report_fix_outcome", "retire_fix", "rollback_repair", "run_approved_checks", "save_fix", "search_fixes",
      "verify_repair",
    ]);
    const discovery = await client.callTool({ name: "discover_vaccines", arguments: { task: "Queue rejects aborted tasks" } });
    const { suggestions } = discovery.structuredContent as { suggestions: { digest: string; review: string }[] };
    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0]?.review, "APPLICABILITY_REQUIRED");
    const inspected = await client.callTool({ name: "inspect_vaccine", arguments: { digest: suggestions[0]!.digest } });
    assert.equal((inspected.structuredContent as { digest: string }).digest, suggestions[0]!.digest);
    const blocked = await client.callTool({ name: "run_approved_checks", arguments: {} });
    assert.equal(blocked.isError, true);
    assert.equal((blocked.structuredContent as { code: string }).code, "APPROVED_CHECK_NOT_CONFIGURED");
  } finally {
    await client.close();
  }
});

test("the installed-command entry point saves across sessions and distinguishes SIE unavailability from a miss", async () => {
  const directory = await mkdtemp(join(tmpdir(), "catizen-mcp-memory-"));
  const executable = fileURLToPath(new URL("../../cli/src/cli.ts", import.meta.url));
  async function connect() {
    const client = new Client({ name: "catizen-fix-memory-test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [executable, "mcp"],
      env: { CATIZEN_FIX_DB: join(directory, "fixes.sqlite3"), SIE_BASE_URL: "", SIE_API_KEY: "", CATIZEN_API_URL: "", CATIZEN_API_TOKEN: "", CATIZEN_NO_AUTH_FILE: "1" },
    }));
    return client;
  }
  const fix = {
    title: "Deduplicate refresh", symptom: "A stale cached response starts a second refresh while one is already pending.",
    context: "JavaScript async cache", resolution: "Reuse the in-flight refresh promise for that cache key.",
    verification: { check: "Two callers shared one refresh", outcome: "passed" },
  };
  try {
    const first = await connect();
    let id: unknown;
    try {
      assert.match(first.getInstructions() ?? "", /search_fixes.*save_fix/);
      const miss = await first.callTool({ name: "search_fixes", arguments: { symptom: fix.symptom } });
      assert.equal((miss.structuredContent as { status: string }).status, "NO_MATCH");
      assert.equal((miss.structuredContent as { action: string }).action, "CONTINUE_WITHOUT_CATIZEN");
      const invalid = await first.callTool({ name: "save_fix", arguments: { ...fix, verification: { ...fix.verification, outcome: "failed" } } });
      assert.equal(invalid.isError, true);
      const saved = await first.callTool({ name: "save_fix", arguments: fix });
      const record = saved.structuredContent as { id?: string; status?: string };
      id = record.id;
      assert.match(String(id), /^sha256:[0-9a-f]{64}$/);
      assert.equal(record.status, "SAVED");
      const exact = await first.callTool({ name: "search_fixes", arguments: { symptom: fix.symptom } });
      assert.equal((exact.structuredContent as { search: { tier: string } }).search.tier, "L0");
      assert.equal((exact.structuredContent as { status: string }).status, "CANDIDATES");
    } finally {
      await first.close();
    }

    const second = await connect();
    try {
      const duplicate = await second.callTool({ name: "save_fix", arguments: fix });
      assert.deepEqual(duplicate.structuredContent, { id, status: "ALREADY_SAVED", verificationSource: "agent-reported" });
      const unavailable = await second.callTool({ name: "search_fixes", arguments: { symptom: "A paraphrased cache refresh issue occurs after repeated stale reads." } });
      assert.equal(unavailable.isError, true);
      assert.deepEqual(unavailable.structuredContent, { status: "SEARCH_UNAVAILABLE", code: "SIE_CONFIGURATION_REQUIRED" });
      const outcomeId = "0192aa00-1bee-4308-97ca-e87655003581";
      const report = { name: "report_fix_outcome", arguments: { id, outcome: "helped", outcomeId } };
      assert.equal(((await second.callTool(report)).structuredContent as { status: string }).status, "RECORDED");
      assert.equal(((await second.callTool(report)).structuredContent as { status: string }).status, "ALREADY_RECORDED");
      const retired = await second.callTool({ name: "retire_fix", arguments: { id, reason: "Outdated cache behavior" } });
      assert.equal((retired.structuredContent as { status: string }).status, "RETIRED");
      const after = await second.callTool({ name: "search_fixes", arguments: { symptom: fix.symptom } });
      assert.equal((after.structuredContent as { status: string }).status, "NO_MATCH");
      const listed = await second.callTool({ name: "list_fixes", arguments: { includeRetired: true } });
      const { fixes } = listed.structuredContent as { fixes: { createdAt: string }[] };
      assert.equal(fixes.length, 1);
      assert.ok(Number.isFinite(Date.parse(fixes[0]!.createdAt)));
      assert.deepEqual(fixes, [{
        ...fix, id, createdAt: fixes[0]!.createdAt,
        helpedCount: 1, retiredReason: "Outdated cache behavior",
      }]);
    } finally {
      await second.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
