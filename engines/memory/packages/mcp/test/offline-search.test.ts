import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { after, test } from "node:test";
import { searchSavedFixesOffline } from "../src/fix-search.ts";
import { openFixStore } from "../src/fix-store.ts";

const community = JSON.parse(readFileSync(new URL("../../../data/community-fixes.json", import.meta.url), "utf8")) as {
  items: Array<{ id: string; createdAt: string; fix: { title: string; symptom: string; context: string; rootCause?: string; resolution: string; verification: { check: string; outcome: "passed" } } }>;
};
const preflight = JSON.parse(readFileSync(new URL("../../../fixtures/evaluation/preflight/cases.json", import.meta.url), "utf8")) as {
  cases: Array<{ id: string; request: string; language: string; expectedFixIds: string[]; isNegative: boolean }>;
};
const agentResults = JSON.parse(readFileSync(new URL("../../../fixtures/evaluation/agent/results-0.3.0.json", import.meta.url), "utf8")) as {
  results: Array<{ scenario: string; codexStdout: string }>;
};
const indexDirectory = mkdtempSync(join(tmpdir(), "catizen-offline-index-"));
const indexStore = openFixStore(join(indexDirectory, "fixes.sqlite"));
indexStore.seedCommunity(community.items);
const fixes = indexStore.list();
after(() => { indexStore.close(); rmSync(indexDirectory, { recursive: true, force: true }); });
async function search(symptom: string, language?: string) {
  return searchSavedFixesOffline({ symptom, ...(language ? { env: { language, frameworks: [], dependencies: {} } } : {}) }, fixes, indexStore.lexical(symptom));
}

test("bundled seed inserts 270 fixes once in one quick transaction", () => {
  const directory = mkdtempSync(join(tmpdir(), "catizen-offline-seed-"));
  const path = join(directory, "fixes.sqlite");
  try {
    const store = openFixStore(path);
    const started = performance.now();
    assert.equal(store.seedCommunity(community.items), 270);
    assert.ok(performance.now() - started < 200);
    assert.equal(store.list().length, 270);
    store.close();
    const reopened = openFixStore(path);
    assert.equal(reopened.seedCommunity(community.items), 0);
    assert.equal(reopened.list().length, 270);
    assert.equal(reopened.get(community.items[0]!.id)?.title, community.items[0]!.fix.title);
    reopened.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("offline lexical search finds four bundled fixes without upstream names", async () => {
  const queries = [
    ["SSE retry field injection bug so CR or LF cannot inject extra SSE fields", "writeSSE did not reject"],
    ["Router options supplied as the string false behave as enabled instead of boolean false", "Router options passed as the string"],
    ["Node HTTP negative timeout crashes with ERR_OUT_OF_RANGE and unhandled timer error", "negative timeout crashed"],
    ["record key stringifying to __proto__ bypasses prototype guard", "__proto__ bypassed the guard"],
  ];
  for (const [symptom, expectedTitle] of queries) {
    const result = await search(symptom!);
    assert.equal(result.status, "CANDIDATES", symptom);
    assert.match(result.candidates[0]!.title, new RegExp(expectedTitle!, "i"));
    assert.equal(result.action, "APPLY_AND_VERIFY");
  }
});

test("Hono CR/LF phrasing matches the SSE retry injection fix", async () => {
  const queries = [
    "SSE retry field lacks CR/LF validation during serialization",
    "SSE retry serialization must reject CR and LF while preserving valid numeric retry values",
  ];
  for (const symptom of queries) {
    const result = await search(symptom);
    assert.equal(result.action, "APPLY_AND_VERIFY", symptom);
    assert.match(result.candidates[0]!.title, /writeSSE.*retry/i);
  }
});

test("offline lexical search rejects diverse unrelated hard negatives", async () => {
  const queries = [
    "JWT signature verification accepts a forged algorithm", "React stale closure in useEffect reads old state",
    "CSS grid layout places an item in the wrong column", "SQL pagination skips duplicate rows at page boundaries",
    "CSV quote escaping breaks fields with embedded quotes", "GraphQL batch loader returns data for the wrong key",
    "Rust mutex deadlock under concurrent writes", "Docker image cache uses a stale layer",
    "HTML button has the wrong color", "Java memory leak in an object cache", "Kubernetes pod restarts after readiness probe",
    "Python async function raises on empty input", "Go HTTP handler returns the wrong status code",
    "Redis connection pool leaks sockets", "Python date parser accepts an invalid leap day",
  ];
  await search(queries[0]!); // Build the in-memory IDF index before measuring query latency.
  const started = performance.now();
  for (const symptom of queries) {
    assert.equal((await search(symptom)).status, "NO_MATCH", symptom);
  }
  assert.ok(performance.now() - started < queries.length * 15, `offline search averaged ${(performance.now() - started) / queries.length}ms per hard negative`);
});

test("offline L1 ranks all labeled preflight requests and rejects every negative", async () => {
  let positiveRankOne = 0;
  let positiveCount = 0;
  let negativeCount = 0;
  let negativeFalsePositives = 0;
  const failures: string[] = [];
  for (const item of preflight.cases) {
    const result = await search(item.request, item.language);
    if (item.isNegative) {
      negativeCount += 1;
      if (result.status !== "NO_MATCH") {
        negativeFalsePositives += 1;
        failures.push(`${item.id}: false positive ${result.candidates[0]?.title}`);
      }
      continue;
    }
    positiveCount += 1;
    if (item.expectedFixIds.includes(result.candidates[0]?.id ?? "")) positiveRankOne += 1;
    else failures.push(`${item.id}: got ${result.candidates[0]?.id ?? "NO_MATCH"}, expected ${item.expectedFixIds.join(",")}`);
  }
  assert.equal(positiveCount, 30);
  assert.equal(negativeCount, 32);
  assert.equal(negativeFalsePositives, 0);
  assert.equal(positiveRankOne, 30, `rank-one positives ${positiveRankOne}/30; ${failures.join("; ")}`);
  assert.equal(failures.length, 0, failures.join("; "));
});

test("offline L1 matches all nine real Codex search calls", async () => {
  const calls = agentResults.results.flatMap(run => run.codexStdout.split("\n").flatMap(line => {
    try {
      const item = JSON.parse(line);
      return item.item?.type === "mcp_tool_call" && item.item.tool === "search_fixes" ? [{ scenario: run.scenario, ...item.item.arguments }] : [];
    } catch { return []; }
  }));
  const unique = [...new Map(calls.map(call => [JSON.stringify(call), call])).values()];
  assert.equal(unique.length, 9);
  const expectedByScenario: Record<string, string> = {
    "hono-sse-retry-injection": "sha256:feb073cf03f53b58ff083cd1623becdb850feaf11a55ddf24e7fe0638b9bb81d",
    "fastify-string-false-option": "sha256:10dda960452a63be296d2484fe0da8638960c8ad6a732208b1238a961e65a794",
    "http-negative-timeout-protected": "sha256:cb8f638d3d740b54318200cea5e70f5dd957a8546aca6871b23b0ca21a3ae5d0",
    "record-proto": "sha256:d16c0d4650b4c2e45b832637e438f9c7996947a19d297f7ceccae6311e7d35ec",
  };
  for (const query of unique) {
    const expected = Object.entries(expectedByScenario).find(([scenario]) => query.scenario.includes(scenario));
    assert.ok(expected, `No expected fix mapping for ${query.symptom} (${query.scenario})`);
    const result = await search([query.symptom, query.context].filter(Boolean).join(" "));
    assert.equal(result.action, "APPLY_AND_VERIFY", query.scenario);
    assert.equal(result.candidates[0]!.id, expected[1]);
  }
});

test("default MCP tool schema stays under 4,200 JSON characters", async () => {
  const serverPath = fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const client = new Client({ name: "schema-size-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { CATIZEN_FIX_DB: join(indexDirectory, "default-tools.sqlite") },
  }));
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 10, JSON.stringify(tools.map(tool => tool.name)));
    assert.ok(JSON.stringify(tools).length <= 4200, `default tools/list is ${JSON.stringify(tools).length} characters`);
  } finally {
    await client.close();
  }
});

test("search_fixes grounds local targetFiles and testCommand from repoPath on hits and misses", async () => {
  const { searchOffline, closeOfflineSearch } = await import("../src/offline-search-tool.ts");
  const prevDb = process.env.CATIZEN_FIX_DB;
  process.env.CATIZEN_FIX_DB = join(indexDirectory, "grounded.sqlite");
  try {
    const honoRepo = fileURLToPath(new URL("../../../fixtures/bench/hono-sse-retry-injection/repo", import.meta.url));
    const sseBefore = readFileSync(join(honoRepo, "src/sse.js"), "utf8");
    const hit = (await searchOffline({ symptom: "SSE retry field allows CR or LF line injection", repoPath: honoRepo })).structuredContent as unknown as {
      status: string;
      action: string;
      candidates: Array<{ id: string; executionPath?: string; deterministicPatch?: { templateId: string; diffPreview: string } }>;
      repoContext?: { targetFiles: Array<{ path: string; excerpt: string }>; testCommand?: string; note?: string };
    };
    assert.equal(hit.status, "CANDIDATES");
    assert.equal(hit.action, "APPLY_AND_VERIFY");
    assert.equal(hit.candidates.length, 1);
    assert.equal(hit.candidates[0]?.executionPath, "EXACT_VERIFIED_REUSE");
    assert.equal(hit.candidates[0]?.deterministicPatch?.templateId, "sse-crlf-injection-guard");
    assert.ok(hit.candidates[0]?.deterministicPatch?.diffPreview);
    assert.equal(readFileSync(join(honoRepo, "src/sse.js"), "utf8"), sseBefore, "search must not mutate the repository");
    assert.ok(hit.repoContext?.targetFiles.some(f => f.path === "src/sse.js" && f.excerpt.includes("retry")));
    assert.equal(hit.repoContext?.testCommand, "npm test");
    assert.match(hit.repoContext?.note ?? "", /ignore upstream/i);

    const csvRepo = fileURLToPath(new URL("../../../fixtures/bench/csv-quoted-newline/repo", import.meta.url));
    const miss = (await searchOffline({ symptom: "CSV reader splits quoted cell with embedded newline into broken rows", repoPath: csvRepo })).structuredContent as {
      status: string;
      action: string;
      candidates: Array<{ deterministicPatch?: unknown }>;
      repoContext?: { targetFiles: Array<{ path: string; excerpt: string }>; testCommand?: string };
    };
    assert.equal(miss.status, "NO_MATCH");
    assert.equal(miss.action, "CONTINUE_WITHOUT_CATIZEN");
    assert.equal(miss.candidates.length, 0);
    assert.equal(miss.candidates.some(candidate => candidate.deterministicPatch), false);
    assert.ok(miss.repoContext?.targetFiles.some(f => f.path === "src/parser.js" && f.excerpt.includes("parseCsv")));
    assert.equal(miss.repoContext?.testCommand, "npm test");
  } finally {
    closeOfflineSearch();
    if (prevDb === undefined) delete process.env.CATIZEN_FIX_DB;
    else process.env.CATIZEN_FIX_DB = prevDb;
  }
});

test("search_fixes rejects a Python urllib3 fix for a JavaScript repo (cross-language false positive)", async () => {
  const { searchOffline, closeOfflineSearch } = await import("../src/offline-search-tool.ts");
  const prevDb = process.env.CATIZEN_FIX_DB;
  process.env.CATIZEN_FIX_DB = join(indexDirectory, "cross-language.sqlite");
  try {
    const jsRepo = fileURLToPath(new URL("../../../fixtures/bench/lru-ttl-update/repo", import.meta.url));
    const result = (await searchOffline({
      symptom: "Bounded TTL-LRU cache updating existing key leaves stale recency and expiration deadline",
      repoPath: jsRepo,
    })).structuredContent as unknown as { status: string; action: string; candidates: Array<{ title: string }> };
    assert.equal(result.status, "NO_MATCH", JSON.stringify(result.candidates));
    assert.equal(result.action, "CONTINUE_WITHOUT_CATIZEN");
    assert.deepEqual(result.candidates, []);
  } finally {
    closeOfflineSearch();
    if (prevDb === undefined) delete process.env.CATIZEN_FIX_DB;
    else process.env.CATIZEN_FIX_DB = prevDb;
  }
});

function leanServerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(CATIZEN_(FIX_DB|API_URL|API_TOKEN|MCP_)|SIE_)/.test(key)) env[key] = value;
  }
  return env;
}

test("catizen mcp --lean registers exactly the coding-agent tools in a small schema", async () => {
  const serverPath = fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const client = new Client({ name: "lean-schema-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath, "--lean"], env: leanServerEnv() }));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ["check_protected_changes", "save_fix", "search_fixes"]);
    assert.ok(JSON.stringify(tools).length <= 1400, `lean tools/list is ${JSON.stringify(tools).length} characters`);
  } finally {
    await client.close();
  }
});

test("catizen mcp --lean returns text-only search results that stay compact on the Hono fixture", async () => {
  const serverPath = fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const honoRepo = fileURLToPath(new URL("../../../fixtures/bench/hono-sse-retry-injection/repo", import.meta.url));
  const client = new Client({ name: "lean-search-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath, "--lean"], env: leanServerEnv() }));
  try {
    const response = await client.callTool({ name: "search_fixes", arguments: { symptom: "SSE retry field allows CR or LF line injection", repoPath: honoRepo } });
    assert.equal("structuredContent" in response, false, "lean responses carry only content[0].text");
    assert.equal(response.content.length, 1);
    const value = JSON.parse((response.content[0] as { text: string }).text) as {
      action: string; search: { tier: string; timing: { totalMs: number } };
      candidates: Array<{ executionPath: string; symptom?: string; verification?: unknown; similarity?: unknown; applicability?: unknown; deterministicPatch?: { diffPreview: string } }>;
      repoContext: { targetFiles: Array<{ path: string; complete?: boolean }>; files?: string[]; note?: string };
    };
    assert.equal(value.action, "APPLY_AND_VERIFY");
    assert.equal(value.search.tier, "L1");
    assert.equal(typeof value.search.timing.totalMs, "number");
    assert.equal(value.candidates[0]?.executionPath, "EXACT_VERIFIED_REUSE");
    for (const dropped of ["symptom", "verification", "similarity", "applicability"] as const) {
      assert.equal(value.candidates[0]?.[dropped], undefined, dropped);
    }
    assert.match(value.candidates[0]!.deterministicPatch!.diffPreview, /^@@ -\d+,\d+ \+\d+,\d+ @@$/m);
    assert.deepEqual(value.repoContext.targetFiles.map(file => file.path), ["src/sse.js"]);
    assert.equal(value.repoContext.targetFiles[0]?.complete, true);
    assert.ok(value.repoContext.files?.includes("src/sse.js"));
    assert.match(value.repoContext.note ?? "", /ignore upstream/i);
    const text = (response.content[0] as { text: string }).text;
    assert.ok(text.length < 3_000, `lean Hono search text is ${text.length} characters`);
  } finally {
    await client.close();
  }
});

test("the lean profile flag accepts only --lean or CATIZEN_MCP_PROFILE=lean", async () => {
  const { parseMcpOptions } = await import("../src/server.ts");
  const previous = process.env.CATIZEN_MCP_PROFILE;
  try {
    delete process.env.CATIZEN_MCP_PROFILE;
    assert.deepEqual(parseMcpOptions([]), { lean: false });
    assert.deepEqual(parseMcpOptions(["--lean"]), { lean: true });
    assert.throws(() => parseMcpOptions(["--verbose"]), /Usage: catizen mcp \[--lean\]/);
    process.env.CATIZEN_MCP_PROFILE = "lean";
    assert.deepEqual(parseMcpOptions([]), { lean: true });
  } finally {
    if (previous === undefined) delete process.env.CATIZEN_MCP_PROFILE;
    else process.env.CATIZEN_MCP_PROFILE = previous;
  }
});

test("deterministic diff previews are compact unified hunks without the idempotence marker", async () => {
  const { findRepairTemplate } = await import("../src/repair-templates.ts");
  const source = "function coerce(val) {\n return Boolean(val);\n}\nexport { coerce };\n";
  const applied = findRepairTemplate("string-false-boolean-option")!.applyDeterministic(source, "boolean.js");
  assert.equal(applied.applied, true);
  assert.equal(applied.diffPreview, [
    "--- source",
    "+++ patched",
    "@@ -1,4 +1,4 @@",
    " function coerce(val) {",
    "- return Boolean(val);",
    "+ return val === 'true' ? true : val === 'false' ? false : Boolean(val);",
    " }",
    " export { coerce };",
    "",
  ].join("\n"));
  assert.match(applied.patchedSource!, /catizen-template:string-false-boolean-option:1\.0\.0/, "patchedSource keeps the marker");
});
