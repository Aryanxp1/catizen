import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

// Every marketplace runs as its own process, as `npm run start` would, and talks to a fixture registry on loopback.
// Tokens are random per run. Each response is checked for them, so a leak fails the test that caused it.

const marketplaceEntry = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const READ_TOKEN = `read-${randomBytes(16).toString("hex")}`;
const WRITE_ONLY_TOKEN = `write-${randomBytes(16).toString("hex")}`;
const UNKNOWN_TOKEN = `unknown-${randomBytes(16).toString("hex")}`;
const FORBIDDEN_IN_OUTPUT = [READ_TOKEN, WRITE_ONLY_TOKEN, UNKNOWN_TOKEN, "hunter2-db-password", "leakme-bearer-0002", "sk-live-LEAKME-0001"];

const digestOf = (char: string) => `sha256:${char.repeat(64)}`;
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const PUBLISHED = digestOf("a");
const REVOKED = digestOf("b");
const NOT_PUBLIC = digestOf("c");
const BROKEN = digestOf("d");
const REPO_ID = uuid(1);
const REPO_HOSTILE = uuid(2);
const REPO_NEW = uuid(3);
const REPO_MISSING = uuid(4);
const JOB_FIRST = uuid(10);
const JOB_SECOND = uuid(11);
const JOB_THIRD = uuid(12);
const JOB_EVENTS_FAIL = uuid(13);
const JOB_SERVER_ERROR = uuid(14);
const RUN_ID = uuid(20);
const PATCH_ID = uuid(30);
const PATCH_WITH_DIFF = uuid(31);
const MISSING_ID = uuid(99);

type Recorded = { path: string; authorization: string | undefined };
const received: Recorded[] = [];

const notFoundBody = { code: "NOT_FOUND", message: "Record was not found" };
const unauthorizedBody = { code: "UNAUTHORIZED", message: "A valid bearer token is required" };
const forbiddenBody = { code: "FORBIDDEN", message: "The token does not grant this operation" };

const publishedVersion = {
  id: "vaccine.stale-completion",
  version: "1.2.0",
  digest: PUBLISHED,
  title: "Stale completion guard",
  contract: "A superseded completion must not overwrite newer state.",
  failureFamily: "stale_completion",
  level: 3,
  state: "published",
  manifest: {
    id: "vaccine.stale-completion",
    version: "1.2.0",
    title: "Stale completion guard",
    contract: "A superseded completion must not overwrite newer state.",
    failure_family: "stale_completion",
    prerequisites: ["Node.js 24 or newer"],
    exclusions: ["Browser-only timers"],
    controls: [{ id: "buggy-target-fails" }, { id: "fixed-target-passes" }],
    oracle: { kind: "regression", command: "node --test" },
    provenance: { source_url: "https://example.test/repo/commit/1", buggy_sha: "1".repeat(40), fixed_sha: "2".repeat(40), attribution: "Example maintainers", license: "MIT" },
  },
  evidence: [
    { kind: "replay", digest: digestOf("7"), sourceUri: "https://example.test/evidence/replay" },
    { kind: "unsafe-link", digest: digestOf("8"), sourceUri: "javascript:alert(4)" },
  ],
};

const jobs = {
  [JOB_FIRST]: {
    id: JOB_FIRST, kind: "check", state: "succeeded", input: { repo: "example-org/widget-service" },
    result: { code: "PASS", api_token: "sk-live-LEAKME-0001", note: "Authorization: Bearer leakme-bearer-0002 forwarded to the worker", summary: "<script>alert(job)</script>" },
    attempt: 1, maxAttempts: 3, createdAt: "2026-12-01T10:00:00.000Z",
  },
  [JOB_SECOND]: { id: JOB_SECOND, kind: "check", state: "failed", input: {}, result: { code: "LEASE_EXHAUSTED" }, attempt: 3, maxAttempts: 3, createdAt: "2026-12-01T10:05:00.000Z" },
  [JOB_THIRD]: { id: JOB_THIRD, kind: "check", state: "waiting_approval", input: {}, result: null, attempt: 0, maxAttempts: 3, createdAt: "2026-12-01T10:09:00.000Z" },
  [JOB_EVENTS_FAIL]: { id: JOB_EVENTS_FAIL, kind: "check", state: "running", input: {}, result: null, attempt: 1, maxAttempts: 3, createdAt: "2026-12-01T10:12:00.000Z" },
};

const jobEvents: Record<string, unknown> = {
  [JOB_FIRST]: { jobId: JOB_FIRST, events: [
    { state: "queued", createdAt: "2026-12-01T10:00:00.000Z" },
    { state: "running", createdAt: "2026-12-01T10:00:02.000Z" },
    { state: "succeeded", createdAt: "2026-12-01T10:00:09.000Z" },
    { action: "transition_reason:<img src=x>", createdAt: "2026-12-01T10:00:10.000Z" },
  ] },
  [JOB_SECOND]: { jobId: JOB_SECOND, events: [
    { state: "queued", createdAt: "2026-12-01T10:05:00.000Z" },
    { state: "failed", createdAt: "2026-12-01T10:07:00.000Z" },
  ] },
};

const repositories: Record<string, unknown> = {
  [REPO_ID]: {
    id: REPO_ID, repoRef: "example-org/widget-service",
    latestSnapshot: { id: uuid(40), commitSha: "4".repeat(40), lockDigest: digestOf("5"), indexStatus: "ready" },
    subscriptions: [{ digest: PUBLISHED, enforced: true }, { digest: REVOKED, enforced: false }],
  },
  [REPO_HOSTILE]: { id: REPO_HOSTILE, repoRef: "<script>alert(1)</script>", latestSnapshot: null, subscriptions: [] },
  [REPO_NEW]: { id: REPO_NEW, repoRef: "example-org/new-service", latestSnapshot: null, subscriptions: [] },
};

const runs: Record<string, unknown> = {
  [RUN_ID]: { id: RUN_ID, manifestDigest: PUBLISHED, outcome: "FAIL", bundleDigest: digestOf("e") },
};

const patchBase = { findingId: PATCH_ID, diffDigest: digestOf("9"), verificationState: "verified", oracleId: "stale-completion-oracle", targetSha: "3".repeat(40), approved: false };
const patches: Record<string, unknown> = {
  [PATCH_ID]: patchBase,
  [PATCH_WITH_DIFF]: {
    ...patchBase, findingId: PATCH_WITH_DIFF, approved: true,
    diff: "--- a/src/queue.ts\n+++ b/src/queue.ts\n@@ -1,3 +1,3 @@\n const state = 'idle';\n-return cancel(job);\n+return cancel(job); // <script>alert(diff)</script>\n",
  },
};

type Answer = { status: number; body: unknown };

function answer(request: IncomingMessage, url: URL): Answer {
  const path = url.pathname;
  const scoped = /^\/api\/v1\/(repositories|jobs|runs|patches)(\/|$)/.test(path);
  if (scoped) {
    const header = request.headers.authorization;
    if (!header) return { status: 401, body: unauthorizedBody };
    if (header === `Bearer ${WRITE_ONLY_TOKEN}`) return { status: 403, body: forbiddenBody };
    if (header !== `Bearer ${READ_TOKEN}`) return { status: 401, body: unauthorizedBody };
  }
  if (path === "/api/v1/vaccines") return { status: 200, body: { items: [publishedVersion], nextCursor: null } };
  if (path.startsWith("/api/v1/versions/")) {
    const value = decodeURIComponent(path.slice("/api/v1/versions/".length));
    if (value === PUBLISHED) return { status: 200, body: publishedVersion };
    if (value === REVOKED) return { status: 410, body: { ...publishedVersion, digest: REVOKED, state: "revoked" } };
    if (value === BROKEN) return { status: 500, body: { code: "API_UNAVAILABLE", message: "relation registry_public_versions failed: password hunter2-db-password" } };
    return { status: 404, body: notFoundBody };
  }
  if (path === "/api/v1/repositories") {
    return { status: 200, body: { items: [
      { id: REPO_ID, repoRef: "example-org/widget-service" },
      { id: REPO_HOSTILE, repoRef: "<script>alert(1)</script>" },
      { id: REPO_NEW, repoRef: "example-org/new-service" },
    ] } };
  }
  const repository = /^\/api\/v1\/repositories\/([^/]+)$/.exec(path)?.[1];
  if (repository) return repositories[repository] ? { status: 200, body: repositories[repository] } : { status: 404, body: notFoundBody };
  if (path === "/api/v1/jobs") {
    const cursor = url.searchParams.get("cursor");
    // The list endpoint returns summaries only: no input, result, or attempt counters.
    const summary = (id: string) => {
      const job = jobs[id as keyof typeof jobs]!;
      return { id: job.id, kind: job.kind, state: job.state, createdAt: job.createdAt };
    };
    if (cursor === null) return { status: 200, body: { items: [summary(JOB_FIRST), summary(JOB_SECOND)], nextCursor: JOB_SECOND } };
    if (cursor === JOB_SECOND) return { status: 200, body: { items: [summary(JOB_THIRD)], nextCursor: null } };
    return { status: 200, body: { items: [], nextCursor: null } };
  }
  const jobEventsMatch = /^\/api\/v1\/jobs\/([^/]+)\/events$/.exec(path)?.[1];
  if (jobEventsMatch) {
    if (jobEventsMatch === JOB_EVENTS_FAIL) return { status: 500, body: { code: "API_UNAVAILABLE", message: "events query failed for hunter2-db-password" } };
    return jobEvents[jobEventsMatch] ? { status: 200, body: jobEvents[jobEventsMatch] } : { status: 404, body: notFoundBody };
  }
  const job = /^\/api\/v1\/jobs\/([^/]+)$/.exec(path)?.[1];
  if (job) {
    if (job === JOB_SERVER_ERROR) return { status: 500, body: { code: "API_UNAVAILABLE", message: "password hunter2-db-password in connection string" } };
    return jobs[job as keyof typeof jobs] ? { status: 200, body: jobs[job as keyof typeof jobs] } : { status: 404, body: notFoundBody };
  }
  const run = /^\/api\/v1\/runs\/([^/]+)$/.exec(path)?.[1];
  if (run) return runs[run] ? { status: 200, body: runs[run] } : { status: 404, body: notFoundBody };
  const patch = /^\/api\/v1\/patches\/([^/]+)$/.exec(path)?.[1];
  if (patch) return patches[patch] ? { status: 200, body: patches[patch] } : { status: 404, body: notFoundBody };
  return { status: 404, body: notFoundBody };
}

async function startFixture(): Promise<{ base: string; close: () => Promise<void> }> {
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fixture.invalid");
    received.push({ path: `${url.pathname}${url.search}`, authorization: request.headers.authorization });
    const result = answer(request, url);
    response.writeHead(result.status, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(result.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

type Marketplace = { base: string; output: () => string; stop: () => Promise<void> };

async function startMarketplace(env: Record<string, string>): Promise<Marketplace> {
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, [marketplaceEntry], {
    env: { PATH: process.env.PATH ?? "", CATIZEN_MARKETPLACE_PORT: String(port), CATIZEN_MARKETPLACE_HOST: "127.0.0.1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  await new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (output.includes("listening on")) { clearInterval(timer); resolve(); }
      else if (child.exitCode !== null || Date.now() - started > 15_000) {
        clearInterval(timer);
        child.kill();
        reject(new Error("marketplace did not start"));
      }
    }, 50);
  });
  return {
    base: `http://127.0.0.1:${port}`,
    output: () => output,
    stop: () => new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", () => resolve());
      child.kill();
    }),
  };
}

type Reply = { status: number; body: string; headers: Headers };

async function send(base: string, path: string, method = "GET"): Promise<Reply> {
  const response = await fetch(new URL(path, base), { method, redirect: "manual" });
  const body = await response.text();
  const headerDump = JSON.stringify([...response.headers]);
  for (const secret of FORBIDDEN_IN_OUTPUT) {
    assert.ok(!body.includes(secret), `response body for ${method} ${path} leaked a secret`);
    assert.ok(!headerDump.includes(secret), `response headers for ${method} ${path} leaked a secret`);
  }
  return { status: response.status, body, headers: response.headers };
}

const registryCalls = () => received.length;

let fixture: { base: string; close: () => Promise<void> } | undefined;
let main: Marketplace;
let anonymous: Marketplace;
let unknownToken: Marketplace;
let writeOnly: Marketplace;
let unreachable: Marketplace;
const running: Marketplace[] = [];

async function launch(env: Record<string, string>): Promise<Marketplace> {
  const marketplace = await startMarketplace(env);
  running.push(marketplace);
  return marketplace;
}

before(async () => {
  fixture = await startFixture();
  main = await launch({ CATIZEN_API_URL: fixture.base, CATIZEN_MARKETPLACE_API_TOKEN: READ_TOKEN });
  anonymous = await launch({ CATIZEN_API_URL: fixture.base });
  unknownToken = await launch({ CATIZEN_API_URL: fixture.base, CATIZEN_MARKETPLACE_API_TOKEN: UNKNOWN_TOKEN });
  writeOnly = await launch({ CATIZEN_API_URL: fixture.base, CATIZEN_MARKETPLACE_API_TOKEN: WRITE_ONLY_TOKEN });
  unreachable = await launch({ CATIZEN_API_URL: `http://127.0.0.1:${await freePort()}`, CATIZEN_MARKETPLACE_API_TOKEN: READ_TOKEN });
});

after(async () => {
  await Promise.all(running.map((marketplace) => marketplace.stop()));
  await fixture?.close();
});

describe("public landing, Explore, and vaccine pages", () => {
  test("landing page shows the hero and design without gradients", async () => {
    const reply = await send(main.base, "/");
    assert.equal(reply.status, 200);
    assert.match(reply.body, /Fix it once\. Give every agent the answer\./);
    assert.ok(!reply.body.toLowerCase().includes("gradient"));
  });

  test("Explore lists published vaccines, links every page, and sends no token", async () => {
    const before = registryCalls();
    const reply = await send(main.base, "/explore");
    assert.equal(reply.status, 200);
    assert.match(reply.body, /Regression vaccines/);
    assert.match(reply.body, /Stale completion guard/);
    // The main nav only advertises the fix-memory product; the registry pages stay reachable by URL.
    for (const href of ['href="/fixes"', 'href="/#how-it-works"', 'href="/#workspaces"']) assert.ok(reply.body.includes(href), `nav link ${href}`);
    for (const href of ['href="/repositories"', 'href="/jobs"', 'href="/patches"']) assert.ok(!reply.body.includes(href), `no nav link ${href}`);
    assert.equal(reply.headers.get("cache-control"), "no-cache");
    assert.equal(received.at(-1)?.authorization, undefined);
    assert.equal(registryCalls(), before + 1);
  });

  test("vaccine detail renders evidence and drops unsafe source schemes", async () => {
    const reply = await send(main.base, `/vaccines/${encodeURIComponent(PUBLISHED)}`);
    assert.equal(reply.status, 200);
    assert.ok(reply.body.includes('href="https://example.test/evidence/replay"'));
    assert.ok(!reply.body.includes("javascript:alert(4)"));
    assert.match(reply.body, /Source unavailable/);
  });

  test("a revoked version answers 410 with the revoked banner", async () => {
    const reply = await send(main.base, `/vaccines/${encodeURIComponent(REVOKED)}`);
    assert.equal(reply.status, 410);
    assert.match(reply.body, /Revoked version/);
  });

  test("a digest that is not public answers 404 and a malformed digest answers 400 without a registry call", async () => {
    const notPublic = await send(main.base, `/vaccines/${encodeURIComponent(NOT_PUBLIC)}`);
    assert.equal(notPublic.status, 404);
    assert.match(notPublic.body, /No published version matches this digest/);
    const before = registryCalls();
    const malformed = await send(main.base, "/vaccines/not-a-digest");
    assert.equal(malformed.status, 400);
    assert.equal(registryCalls(), before);
  });

  test("a registry 500 answers 503 without echoing the upstream body", async () => {
    const reply = await send(main.base, `/vaccines/${encodeURIComponent(BROKEN)}`);
    assert.equal(reply.status, 503);
    assert.match(reply.body, /Registry unavailable/);
  });

  test("unknown paths answer 404 and non-GET methods answer 405", async () => {
    assert.equal((await send(main.base, "/no-such-page")).status, 404);
    const post = await send(main.base, "/publish", "POST");
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET");
  });
});

describe("organization pages with a read token", () => {
  test("repositories list escapes hostile names and calls the registry with the read token", async () => {
    const reply = await send(main.base, "/repositories");
    assert.equal(reply.status, 200);
    assert.match(reply.body, /example-org\/widget-service/);
    assert.ok(reply.body.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(!reply.body.includes("<script>"));
    assert.equal(received.at(-1)?.path, "/api/v1/repositories");
    assert.equal(received.at(-1)?.authorization, `Bearer ${READ_TOKEN}`);
    assert.equal(reply.headers.get("cache-control"), "no-store");
  });

  test("repository detail shows the latest snapshot and subscriptions, with empty states", async () => {
    const populated = await send(main.base, `/repositories/${REPO_ID}`);
    assert.equal(populated.status, 200);
    assert.match(populated.body, /Enforced/);
    assert.match(populated.body, /Not enforced/);
    assert.ok(populated.body.includes(`href="/vaccines/${encodeURIComponent(PUBLISHED)}"`));
    assert.ok(populated.body.includes("4".repeat(40)));
    const empty = await send(main.base, `/repositories/${REPO_NEW}`);
    assert.equal(empty.status, 200);
    assert.match(empty.body, /No snapshot has been indexed/);
    assert.match(empty.body, /No vaccines are subscribed/);
    const hostile = await send(main.base, `/repositories/${REPO_HOSTILE}`);
    assert.ok(hostile.body.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(!hostile.body.includes("<script>"));
  });

  test("a malformed repository id answers 404 without a registry call, and a missing one answers 404", async () => {
    const before = registryCalls();
    assert.equal((await send(main.base, "/repositories/not-a-uuid")).status, 404);
    assert.equal(registryCalls(), before);
    const missing = await send(main.base, `/repositories/${REPO_MISSING}`);
    assert.equal(missing.status, 404);
    assert.match(missing.body, /Repository not found/);
  });

  test("the run console pages with a cursor and rejects a malformed cursor before calling the registry", async () => {
    const first = await send(main.base, "/jobs");
    assert.equal(first.status, 200);
    assert.ok(first.body.includes(`href="/jobs/${JOB_FIRST}"`));
    assert.ok(first.body.includes(`href="/jobs?cursor=${JOB_SECOND}"`));
    assert.equal(first.headers.get("cache-control"), "no-store");
    const second = await send(main.base, `/jobs?cursor=${JOB_SECOND}`);
    assert.equal(second.status, 200);
    assert.ok(second.body.includes(`href="/jobs/${JOB_THIRD}"`));
    assert.ok(!second.body.includes("Next page"));
    assert.equal(received.at(-1)?.path, `/api/v1/jobs?cursor=${JOB_SECOND}`);
    const before = registryCalls();
    const malformed = await send(main.base, "/jobs?cursor=bad-cursor");
    assert.equal(malformed.status, 422);
    assert.equal(registryCalls(), before);
  });

  test("job detail shows state, attempts, a redacted result, and events", async () => {
    const reply = await send(main.base, `/jobs/${JOB_FIRST}`);
    assert.equal(reply.status, 200);
    assert.match(reply.body, /<dd>1 of 3<\/dd>/);
    assert.match(reply.body, /\[redacted\]/);
    assert.ok(reply.body.includes("Bearer [redacted]"));
    assert.ok(reply.body.includes("&lt;script&gt;alert(job)&lt;/script&gt;"));
    assert.ok(!reply.body.includes("<script>"));
    assert.ok(reply.body.includes("transition_reason:&lt;img src=x&gt;"));
    assert.match(reply.body, /status verified">succeeded/);
  });

  test("job detail keeps the job when only its events fail, and reports the events failure", async () => {
    const reply = await send(main.base, `/jobs/${JOB_EVENTS_FAIL}`);
    assert.equal(reply.status, 200);
    assert.match(reply.body, /Events are temporarily unavailable/);
    assert.match(reply.body, /status neutral">running/);
  });

  test("a registry 500 on a job answers 503 without leaking the upstream message", async () => {
    const reply = await send(main.base, `/jobs/${JOB_SERVER_ERROR}`);
    assert.equal(reply.status, 503);
    assert.match(reply.body, /Registry unavailable/);
  });

  test("a run shows its recorded outcome and links to the vaccine version", async () => {
    const reply = await send(main.base, `/runs/${RUN_ID}`);
    assert.equal(reply.status, 200);
    assert.match(reply.body, /status danger">fail</);
    assert.ok(reply.body.includes(`href="/vaccines/${encodeURIComponent(PUBLISHED)}"`));
    assert.equal((await send(main.base, `/runs/${MISSING_ID}`)).status, 404);
  });

  test("the repair lookup redirects a valid id and rejects an invalid one", async () => {
    const form = await send(main.base, "/patches");
    assert.equal(form.status, 200);
    assert.match(form.body, /name="id"/);
    const redirect = await send(main.base, `/patches?id=${PATCH_ID}`);
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), `/patches/${PATCH_ID}`);
    const invalid = await send(main.base, "/patches?id=garbage");
    assert.equal(invalid.status, 422);
    assert.match(invalid.body, /Finding IDs are UUIDs/);
  });

  test("repair review without diff text says so, shows the digest, and has no approve control", async () => {
    const reply = await send(main.base, `/patches/${PATCH_ID}`);
    assert.equal(reply.status, 200);
    assert.match(reply.body, /not the diff text/);
    assert.ok(reply.body.includes(patchBase.diffDigest));
    assert.match(reply.body, /No repair approval recorded/);
    assert.ok(reply.body.includes("<code>POST /api/v1/approvals</code>"));
    assert.ok(!/<button|<form/i.test(reply.body));
    assert.equal((await send(main.base, `/patches/${MISSING_ID}`)).status, 404);
  });

  test("repair review renders a supplied diff with styled added, removed, and hunk lines, escaped", async () => {
    const reply = await send(main.base, `/patches/${PATCH_WITH_DIFF}`);
    assert.equal(reply.status, 200);
    assert.match(reply.body, /<pre class="diff"/);
    assert.match(reply.body, /aria-label="Patch before"/);
    assert.match(reply.body, /aria-label="Patch after"/);
    assert.match(reply.body, /diff-add/);
    assert.match(reply.body, /diff-del/);
    assert.match(reply.body, /diff-hunk/);
    assert.match(reply.body, /diff-file/);
    assert.ok(reply.body.includes("&lt;script&gt;alert(diff)&lt;/script&gt;"));
    assert.ok(!reply.body.includes("<script>"));
    assert.match(reply.body, /Repair approval recorded/);
  });
});

describe("Publish wizard", () => {
  test("without a digest it shows the guide and makes no registry call", async () => {
    const before = registryCalls();
    const reply = await send(main.base, "/publish");
    assert.equal(reply.status, 200);
    assert.match(reply.body, /Enter a version digest/);
    assert.ok(reply.body.includes("sha256:YOUR_DIGEST"));
    assert.equal(registryCalls(), before);
    assert.ok(!/method="post"/i.test(reply.body));
  });

  test("a published digest shows its state, level, remaining steps, and the README commands filled in", async () => {
    const reply = await send(main.base, `/publish?digest=${encodeURIComponent(PUBLISHED)}`);
    assert.equal(reply.status, 200);
    assert.match(reply.body, /L3 · Transferred/);
    assert.match(reply.body, /status verified">published</);
    assert.match(reply.body, /Remaining steps: none/);
    assert.ok(reply.body.includes(`/api/v1/versions/${PUBLISHED}/transitions`));
    assert.ok(reply.body.includes(`If-Match: &quot;${PUBLISHED}&quot;`));
    assert.ok(reply.body.includes("--data &#39;{&quot;to&quot;:&quot;pending_review&quot;"));
    assert.ok(!/method="post"/i.test(reply.body));
  });

  test("a digest the public view cannot show is reported as not public, not as published", async () => {
    const reply = await send(main.base, `/publish?digest=${encodeURIComponent(NOT_PUBLIC)}`);
    assert.equal(reply.status, 200);
    assert.match(reply.body, /Not visible in the public registry/);
    assert.match(reply.body, /Unconfirmed/);
    assert.ok(!reply.body.includes("Remaining steps: none"));
  });

  test("a revoked digest is shown as revoked", async () => {
    const reply = await send(main.base, `/publish?digest=${encodeURIComponent(REVOKED)}`);
    assert.equal(reply.status, 200);
    assert.match(reply.body, /status danger">revoked</);
    assert.match(reply.body, /Revoked versions cannot return to publication/);
  });

  test("a malformed digest answers 422, and an echoed hostile value is escaped", async () => {
    const reply = await send(main.base, "/publish?digest=%3Cscript%3Ealert(1)%3C%2Fscript%3E");
    assert.equal(reply.status, 422);
    assert.match(reply.body, /Enter a full digest/);
    assert.ok(reply.body.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(!reply.body.includes("<script>"));
  });

  test("a registry failure answers 503 and keeps the digest form available", async () => {
    const reply = await send(main.base, `/publish?digest=${encodeURIComponent(BROKEN)}`);
    assert.equal(reply.status, 503);
    assert.match(reply.body, /Registry unavailable/);
    assert.match(reply.body, /name="digest"/);
  });
});

describe("token and configuration states", () => {
  test("organization views without a token show the explicit API token state and make no registry call", async () => {
    const paths = ["/repositories", `/repositories/${REPO_ID}`, "/jobs", `/jobs/${JOB_FIRST}`, `/runs/${RUN_ID}`, `/patches/${PATCH_ID}`];
    for (const path of paths) {
      const before = registryCalls();
      const reply = await send(anonymous.base, path);
      assert.equal(reply.status, 503, path);
      assert.match(reply.body, /Organization views need an API token/, path);
      assert.match(reply.body, /CATIZEN_MARKETPLACE_API_TOKEN/, path);
      assert.equal(registryCalls(), before, `${path} must not call the registry`);
    }
  });

  test("public pages keep working without a token", async () => {
    assert.equal((await send(anonymous.base, "/")).status, 200);
    assert.equal((await send(anonymous.base, "/explore")).status, 200);
    assert.equal((await send(anonymous.base, `/publish?digest=${encodeURIComponent(PUBLISHED)}`)).status, 200);
  });

  test("a token the registry rejects answers 502 with the token message, distinct from a missing record", async () => {
    const reply = await send(unknownToken.base, "/repositories");
    assert.equal(reply.status, 502);
    assert.match(reply.body, /Registry rejected the marketplace token/);
    assert.ok(!/not found/i.test(reply.body));
  });

  test("a token without the read scope answers 502 with the scope message", async () => {
    const reply = await send(writeOnly.base, "/jobs");
    assert.equal(reply.status, 502);
    assert.match(reply.body, /Marketplace token lacks read access/);
  });

  test("an unreachable registry answers 503 on organization and public pages", async () => {
    const organization = await send(unreachable.base, "/repositories");
    assert.equal(organization.status, 503);
    assert.match(organization.body, /Registry unavailable/);
    const wizard = await send(unreachable.base, `/publish?digest=${encodeURIComponent(PUBLISHED)}`);
    assert.equal(wizard.status, 503);
    assert.match(wizard.body, /name="digest"/);
    assert.equal((await send(unreachable.base, "/explore")).status, 503);
  });

  test("a marketplace started with a malformed token refuses to start without echoing it", async () => {
    const badToken = "bad token with spaces 123";
    const child = spawn(process.execPath, [marketplaceEntry], {
      env: { PATH: process.env.PATH ?? "", CATIZEN_MARKETPLACE_PORT: String(await freePort()), CATIZEN_MARKETPLACE_API_TOKEN: badToken },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    assert.notEqual(code, 0);
    assert.match(stderr, /CATIZEN_MARKETPLACE_API_TOKEN must be/);
    assert.ok(!stderr.includes(badToken));
  });

  test("no marketplace process printed any token", () => {
    for (const marketplace of [main, anonymous, unknownToken, writeOnly, unreachable]) {
      for (const secret of FORBIDDEN_IN_OUTPUT) assert.ok(!marketplace.output().includes(secret));
    }
  });
});
