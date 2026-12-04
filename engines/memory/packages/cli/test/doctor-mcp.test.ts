import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { configureFixSync } from "../../mcp/src/fix-sync.ts";
import { type FixInput, openFixStore } from "../../mcp/src/fix-store.ts";

const executable = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const model = "sentence-transformers/all-MiniLM-L6-v2";
const token = "tok-fixture-7f3a9c1e5b2d4086";
const wrongToken = "tok-wrong-9e1d2c3b4a596877";

const fix: FixInput = {
  title: "Retry lost the saved result",
  symptom: "A repeated request created another memory entry.",
  context: "The client retried after its connection closed.",
  resolution: "Use a digest of canonical fix content as the primary key.",
  verification: { check: "node --test packages/cli/test/doctor-mcp.test.ts", outcome: "passed" },
};

interface Report {
  status: "ok" | "warn" | "fail";
  exitCode: 0 | 1;
  checks: { id: string; status: "ok" | "warn" | "fail"; message: string; details?: Record<string, unknown> }[];
}

interface Result { status: number | null; stdout: string; stderr: string }

// The child inherits no SIE_* or CATIZEN_* settings, so each test controls its own environment.
// Asynchronous on purpose: the fake SIE and team servers run in this process and must keep answering.
function run(args: string[], env: Record<string, string | undefined> = {}): Promise<Result> {
  const inherited = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.startsWith("SIE_") && !key.startsWith("CATIZEN_")));
  const merged: NodeJS.ProcessEnv = { ...inherited };
  for (const [key, value] of Object.entries(env)) if (value !== undefined) merged[key] = value;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [executable, ...args], { env: merged });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function doctor(args: string[], env?: Record<string, string | undefined>) {
  return run(["doctor", "--mcp", ...args, "--json"], env);
}

function report(result: Result): Report {
  return JSON.parse(result.stdout) as Report;
}

function check(output: Report, id: string) {
  const found = output.checks.find((item) => item.id === id);
  assert.ok(found, `missing check ${id}`);
  return found;
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}

// Stands in for SIE's model route; the inference client verifies models with GET /v1/models/{id}.
const fakeSie = (request: IncomingMessage, response: ServerResponse) => {
  const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  if (path.startsWith("/v1/models/")) json(response, 200, { id: path.slice("/v1/models/".length) });
  else json(response, 404, { code: "NOT_FOUND" });
};

// Stands in for the team API's health route and authenticated fix feed.
const fakeTeamApi = (request: IncomingMessage, response: ServerResponse) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/healthz") return json(response, 200, { ready: true });
  if (url.pathname === "/api/v1/fixes") {
    if (request.headers.authorization !== `Bearer ${token}`) return json(response, 401, { code: "UNAUTHORIZED" });
    return json(response, 200, { items: [], nextCursor: "0", hasMore: false });
  }
  return json(response, 404, { code: "NOT_FOUND" });
};

async function withFixture(run: (fixture: { root: string; repo: string; db: string; sie: string; team: string }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "catizen-doctor-"));
  const repo = join(root, "repo");
  await mkdir(repo);
  const sie = await listen(fakeSie);
  const team = await listen(fakeTeamApi);
  try {
    await run({ root, repo, db: join(root, "fixes.sqlite3"), sie: sie.url, team: team.url });
  } finally {
    await sie.close();
    await team.close();
    await rm(root, { recursive: true, force: true });
  }
}

const sieEnv = (sie: string) => ({ SIE_BASE_URL: sie, SIE_EMBED_MODEL: model, SIE_RERANK_MODEL: "cross-encoder/rerank" });

test("doctor --mcp reports a healthy configuration and never prints the API token", async () => {
  await withFixture(async ({ repo, db, sie, team }) => {
    assert.equal((await run(["init", "--mcp", "--hooks", "--repo", repo, "--client", "all"])).status, 0);
    const result = await doctor(["--repo", repo], { ...sieEnv(sie), CATIZEN_FIX_DB: db, CATIZEN_API_URL: team, CATIZEN_API_TOKEN: token });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.includes(token), false);

    const output = report(result);
    assert.equal(output.status, "ok");
    assert.equal(output.exitCode, 0);
    assert.deepEqual(output.checks.map((item) => item.status), output.checks.map(() => "ok"));
    assert.deepEqual(check(output, "sie").details, { embed: model, rerank: "cross-encoder/rerank" });
    assert.equal(check(output, "sync:feed").status, "ok");

    // The team-scoped database is created by the MCP server on first use. Doctor must not create it.
    const namespace = configureFixSync({ CATIZEN_API_URL: team, CATIZEN_API_TOKEN: token })!.namespace;
    assert.equal(existsSync(`${db}.team-${namespace}`), false);
    assert.equal(existsSync(db), false);
  });
});

test("doctor --mcp warns about quarantined and pending sync events without modifying the database", async () => {
  await withFixture(async ({ db, sie }) => {
    const store = openFixStore(db, true);
    const { id } = store.save(fix);
    const eventId = randomUUID();
    assert.equal(store.mutate({ type: "outcome", id, outcome: "helped" }, eventId), "RECORDED");
    store.reject(eventId, 422, "INVALID_FIX_EVENT");
    store.close();
    const before = await readFile(db);

    const result = await doctor([], { ...sieEnv(sie), CATIZEN_FIX_DB: db });
    assert.equal(result.status, 0, result.stderr);
    const output = report(result);
    assert.equal(output.status, "warn");
    const fixDb = check(output, "fix-db");
    assert.equal(fixDb.status, "warn");
    assert.deepEqual(fixDb.details, { scope: "local", active: 1, pending: 1, quarantined: 1 });
    assert.match(fixDb.message, /rejected by the API and quarantined/);
    assert.deepEqual(await readFile(db), before);
  });
});

test("doctor --mcp reads the team-scoped database the MCP server would use for the configured origin", async () => {
  await withFixture(async ({ db, sie, team }) => {
    const namespace = configureFixSync({ CATIZEN_API_URL: team, CATIZEN_API_TOKEN: token })!.namespace;
    const store = openFixStore(`${db}.team-${namespace}`, true);
    const { id } = store.save(fix);
    const eventId = randomUUID();
    store.mutate({ type: "outcome", id, outcome: "failed" }, eventId);
    store.reject(eventId, 422, "INVALID_FIX_EVENT");
    store.close();

    const result = await doctor([], { ...sieEnv(sie), CATIZEN_FIX_DB: db, CATIZEN_API_URL: team, CATIZEN_API_TOKEN: token });
    assert.equal(result.status, 0, result.stderr);
    const output = report(result);
    assert.equal(output.status, "warn");
    // The save stays queued for delivery; the rejected outcome was removed from the queue and counted as quarantined.
    assert.deepEqual(check(output, "fix-db").details, { scope: "team-scoped", active: 1, pending: 1, quarantined: 1 });
    assert.equal(existsSync(db), false);
    assert.equal(result.stdout.includes(token), false);
  });
});

test("doctor --mcp fails a missing API token without echoing configuration secrets", async () => {
  await withFixture(async ({ repo, db, sie, team }) => {
    const result = await doctor(["--repo", repo], { ...sieEnv(sie), CATIZEN_FIX_DB: db, CATIZEN_API_URL: team, CATIZEN_API_TOKEN: "   " });
    assert.equal(result.status, 1, result.stdout);
    const output = report(result);
    assert.equal(output.status, "fail");
    assert.equal(output.exitCode, 1);
    const sync = check(output, "sync:config");
    assert.equal(sync.status, "fail");
    assert.match(sync.message, /CATIZEN_API_TOKEN/);
    assert.equal(result.stdout.includes(team), false);
  });
});

test("doctor --mcp rejects a wrong token as a failure and never prints it", async () => {
  await withFixture(async ({ repo, db, sie, team }) => {
    const result = await doctor(["--repo", repo], { ...sieEnv(sie), CATIZEN_FIX_DB: db, CATIZEN_API_URL: team, CATIZEN_API_TOKEN: wrongToken });
    assert.equal(result.status, 1);
    const output = report(result);
    assert.equal(check(output, "sync:healthz").status, "ok");
    const feed = check(output, "sync:feed");
    assert.equal(feed.status, "fail");
    assert.match(feed.message, /token rejected \(HTTP 401\)/);
    assert.equal(result.stdout.includes(wrongToken), false);
    assert.equal(result.stderr.includes(wrongToken), false);
  });
});

test("doctor --mcp fails when a configured SIE endpoint is unreachable", async () => {
  await withFixture(async ({ db }) => {
    const closed = await listen(fakeSie);
    await closed.close();
    const result = await doctor([], { ...sieEnv(closed.url), CATIZEN_FIX_DB: db });
    assert.equal(result.status, 1);
    const sie = check(report(result), "sie");
    assert.equal(sie.status, "fail");
    assert.match(sie.message, /unreachable/);
  });
});

test("doctor --mcp reports an empty repository and an uninitialized database without creating files", async () => {
  await withFixture(async ({ repo, db }) => {
    const result = await doctor(["--repo", repo], { CATIZEN_FIX_DB: db });
    assert.equal(result.status, 0, result.stderr);
    const output = report(result);
    assert.equal(output.status, "warn");
    assert.equal(check(output, "agent:.mcp.json").status, "warn");
    assert.equal(check(output, "agent:.claude/settings.json").status, "ok");
    assert.equal(check(output, "fix-db").status, "ok");
    assert.match(check(output, "fix-db").message, /not initialized yet/);
    assert.equal(check(output, "sie").status, "warn");
    assert.equal(existsSync(db), false);
    assert.deepEqual(await readdir(repo), []);
  });
});

test("doctor --mcp fails on broken agent configuration and a missing repository", async () => {
  await withFixture(async ({ root, repo, db, sie }) => {
    await writeFile(join(repo, ".mcp.json"), "{");
    const broken = report(await doctor(["--repo", repo], { ...sieEnv(sie), CATIZEN_FIX_DB: db }));
    assert.equal(broken.status, "fail");
    assert.equal(check(broken, "agent:.mcp.json").status, "fail");

    const missing = report(await doctor(["--repo", join(root, "absent")], { ...sieEnv(sie), CATIZEN_FIX_DB: db }));
    assert.equal(missing.status, "fail");
    assert.equal(check(missing, "repo").status, "fail");
  });
});

// Stands in for apps/api: the authenticated SIE proxy under /api/v1/sie, with the fix feed and health routes delegated.
function fakeHostedApi(sieStatus: number, probes: string[]) {
  return (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (!url.pathname.startsWith("/api/v1/sie/")) return fakeTeamApi(request, response);
    probes.push(`${request.headers.authorization ?? "none"} ${url.pathname}`);
    if (request.headers.authorization !== `Bearer ${token}`) return json(response, 401, { code: "UNAUTHORIZED" });
    const route = url.pathname.slice("/api/v1/sie".length);
    if (!route.startsWith("/v1/models/")) return json(response, 404, { code: "NOT_FOUND" });
    return json(response, sieStatus, sieStatus === 200 ? { id: route.slice("/v1/models/".length) } : { code: "SIE_DISABLED" });
  };
}

const hostedModelPath = "/api/v1/sie/v1/models/Snowflake/snowflake-arctic-embed-l-v2.0";

test("doctor --mcp probes the hosted SIE proxy with only CATIZEN_API_URL and token set", async () => {
  await withFixture(async ({ repo, db }) => {
    const probes: string[] = [];
    const hosted = await listen(fakeHostedApi(200, probes));
    try {
      const result = await doctor(["--repo", repo], { CATIZEN_FIX_DB: db, CATIZEN_API_URL: hosted.url, CATIZEN_API_TOKEN: token });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.includes(token), false);
      const sie = check(report(result), "sie");
      assert.equal(sie.status, "ok");
      assert.equal(sie.message, "reachable via hosted SIE proxy; embed model Snowflake/snowflake-arctic-embed-l-v2.0, rerank model Qwen/Qwen3-Reranker-0.6B");
      assert.deepEqual(sie.details, {
        embed: "Snowflake/snowflake-arctic-embed-l-v2.0",
        rerank: "Qwen/Qwen3-Reranker-0.6B",
        mode: "hosted-proxy",
      });
      assert.deepEqual(probes, [`Bearer ${token} ${hostedModelPath}`]);
    } finally {
      await hosted.close();
    }
  });
});

test("doctor --mcp warns when the hosted SIE proxy is disabled on the server", async () => {
  await withFixture(async ({ repo, db }) => {
    const hosted = await listen(fakeHostedApi(503, []));
    try {
      const result = await doctor(["--repo", repo], { CATIZEN_FIX_DB: db, CATIZEN_API_URL: hosted.url, CATIZEN_API_TOKEN: token });
      assert.equal(result.status, 0, result.stderr);
      const sie = check(report(result), "sie");
      assert.equal(sie.status, "warn");
      assert.equal(sie.message, "hosted SIE proxy is disabled or unconfigured on CATIZEN_API_URL; set SIE_BASE_URL or enable CATIZEN_SIE_PROXY=1 on the server");
      assert.equal(sie.details?.mode, "hosted-proxy");
      assert.equal(result.stdout.includes(token), false);
    } finally {
      await hosted.close();
    }
  });
});

test("doctor --mcp fails the hosted SIE probe when the token is rejected", async () => {
  await withFixture(async ({ repo, db }) => {
    const probes: string[] = [];
    const hosted = await listen(fakeHostedApi(200, probes));
    try {
      const result = await doctor(["--repo", repo], { CATIZEN_FIX_DB: db, CATIZEN_API_URL: hosted.url, CATIZEN_API_TOKEN: wrongToken });
      assert.equal(result.status, 1);
      const sie = check(report(result), "sie");
      assert.equal(sie.status, "fail");
      assert.match(sie.message, /hosted SIE proxy rejected authentication \(HTTP 401\)/);
      assert.equal(result.stdout.includes(wrongToken), false);
    } finally {
      await hosted.close();
    }
  });
});

test("doctor keeps its environment report without --mcp and rejects --repo without --mcp", async () => {
  await withFixture(async ({ repo }) => {
    const environment = await run(["doctor", "--json"]);
    const parsed = JSON.parse(environment.stdout) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed), ["node", "git", "docker", "sieConfigured"]);

    const misuse = await run(["doctor", "--repo", repo]);
    assert.equal(misuse.status, 3);
    assert.equal(misuse.stdout, "");
    assert.match(misuse.stderr, /doctor --mcp/);
  });
});
