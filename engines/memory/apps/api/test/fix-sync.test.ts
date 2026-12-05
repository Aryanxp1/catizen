import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import pg from "pg";
import { digestJson } from "@catizen/protocol";
import { fixInput } from "../../../packages/mcp/src/fix-sync.ts";
import { verifyPackagedFixSync } from "../../../packages/mcp/test/packaged-fix-sync.ts";
import { FixSyncError, parseFixCursor, parseFixEvent } from "../src/fix-sync.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const serverPath = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const image = "pgvector/pgvector@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd";

function fixOf(title: string, overrides: Record<string, unknown> = {}) {
  return {
    title,
    symptom: `${title} symptom`,
    context: "queue 7.x with signal option",
    rootCause: "Signal checked after dispatch",
    resolution: "Check the signal before dispatch",
    verification: { check: "npm test -- queue", outcome: "passed" },
    ...overrides,
  };
}

function idOf(fix: ReturnType<typeof fixOf>) {
  return digestJson(fix);
}

function saveOf(eventId: string, fix: ReturnType<typeof fixOf>) {
  return { eventId, type: "save", fix, id: idOf(fix), createdAt: "2026-12-03T10:00:00.000Z" };
}

function assertRejects(input: unknown, code: string) {
  assert.throws(() => parseFixEvent(input), (error: unknown) => error instanceof FixSyncError && error.code === code);
}

test("fix events are validated strictly without a database", () => {
  const fix = fixOf("Abort queued job");
  const eventId = randomUUID();
  const parsed = parseFixEvent(saveOf(eventId, fix));
  assert.equal(parsed.type, "save");
  assert.deepEqual(parsed.type === "save" ? parsed.fix : undefined, fix);

  const withoutRoot = fixOf("No root cause", {});
  delete (withoutRoot as Partial<typeof withoutRoot>).rootCause;
  assert.equal(parseFixEvent(saveOf(eventId, withoutRoot)).type, "save");

  assertRejects({ ...saveOf(eventId, fix), id: digestJson(fixOf("Other")) }, "FIX_DIGEST_MISMATCH");
  assertRejects({ ...saveOf(eventId, fix), actorId: randomUUID() }, "INVALID_FIX_EVENT");
  // Malformed fixes cannot be digested, so these events reuse the valid id; field validation must reject them first.
  const rawSave = (malformed: unknown) => ({ eventId, type: "save", fix: malformed, id: idOf(fix), createdAt: "2026-12-03T10:00:00.000Z" });
  assertRejects(rawSave({ ...fix, extra: "x" }), "INVALID_FIX_EVENT");
  assertRejects(rawSave({ ...fix, verification: { check: "npm test", outcome: "failed" } }), "INVALID_FIX_EVENT");
  assertRejects(rawSave({ ...fix, verification: { check: "npm test", outcome: "passed", extra: 1 } }), "INVALID_FIX_EVENT");
  assertRejects(rawSave({ ...fix, context: undefined }), "INVALID_FIX_EVENT");
  assertRejects(rawSave({ ...fix, title: "   " }), "INVALID_FIX_EVENT");
  assertRejects(rawSave({ ...fix, title: "bad\u0000title" }), "INVALID_FIX_EVENT");
  assertRejects(rawSave({ ...fix, title: "lone \ud800 surrogate" }), "INVALID_FIX_EVENT");
  assertRejects(rawSave({ ...fix, title: "x".repeat(201) }), "INVALID_FIX_EVENT");
  assertRejects({ ...saveOf(eventId, fix), createdAt: "2026-12-03 10:00" }, "INVALID_FIX_EVENT");
  assertRejects({ ...saveOf(eventId, fix), eventId: eventId.toUpperCase() }, "INVALID_FIX_EVENT");
  assertRejects({ ...saveOf(eventId, fix), eventId: "not-a-uuid" }, "INVALID_FIX_EVENT");
  assertRejects({ eventId, type: "unknown" }, "INVALID_FIX_EVENT");

  const outcome = { eventId, type: "outcome", id: parsed.type === "save" ? parsed.id : "", outcome: "helped" };
  assert.equal(parseFixEvent(outcome).type, "outcome");
  assertRejects({ ...outcome, outcome: "passed" }, "INVALID_FIX_EVENT");
  for (const eventId of ["00000000-0000-0000-0000-000000000000", "ffffffff-ffff-ffff-ffff-ffffffffffff"]) {
    assertRejects({ ...outcome, eventId }, "INVALID_FIX_EVENT");
  }

  const retire = { eventId, type: "retire", id: outcome.id, reason: "Superseded by the queue fix" };
  assert.equal(parseFixEvent(retire).type, "retire");
  assertRejects({ ...retire, reason: "x".repeat(501) }, "INVALID_FIX_EVENT");
  assertRejects({ ...retire, id: "sha256:short" }, "INVALID_FIX_EVENT");
});

test("fix cursors are bounded decimal strings", () => {
  assert.equal(parseFixCursor(null), "0");
  assert.equal(parseFixCursor("42"), "42");
  assert.equal(parseFixCursor("9223372036854775807"), "9223372036854775807");
  for (const value of ["-1", "01", "", "1.5", "9223372036854775808", "abc"]) {
    assert.throws(() => parseFixCursor(value), (error: unknown) => error instanceof FixSyncError && error.code === "INVALID_CURSOR", value);
  }
});

test("MCP save limits agree with the API across fields and Unicode", async (t) => {
  const limits = { title: 160, symptom: 1200, context: 600, rootCause: 1200, resolution: 2400, check: 500 };
  for (const [field, limit] of Object.entries(limits)) {
    await t.test(field, () => {
      const build = (value: string) => field === "check"
        ? fixOf("Cache error", { verification: { check: value, outcome: "passed" } })
        : fixOf("Cache error", { [field]: value });
      const eventId = randomUUID();
      for (const value of ["é".repeat(limit), "🙂".repeat(limit / 2)]) {
        const fix = build(value);
        assert.deepEqual(fixInput.parse(fix), fix);
        assert.deepEqual(parseFixEvent(saveOf(eventId, fix)), saveOf(eventId, fix));
      }
      const id = idOf(build("valid"));
      for (const value of ["a".repeat(limit + 1), "", "   ", "\ud800", "\0"]) {
        const fix = build(value);
        assert.equal(fixInput.safeParse(fix).success, false);
        assertRejects({ eventId, id, type: "save", fix, createdAt: "2026-12-03T10:00:00.000Z" }, "INVALID_FIX_EVENT");
      }
    });
  }
});

test("fix sync feed uses migrations, scoped tokens, idempotency, and ordering on disposable Postgres", { timeout: 240_000 }, async () => {
  const name = `catizen-fix-test-${randomBytes(5).toString("hex")}`;
  const secret = () => randomBytes(24).toString("hex");
  const passwords = { reader: secret(), writer: secret(), worker: secret(), owner: secret() };
  const tokens = { write: secret(), reviewer: secret(), noFix: secret(), orgB: secret(), disabled: secret() };
  const hash = (token: string) => createHash("sha256").update(token).digest();
  const started: ChildProcess[] = [];
  let owner: pg.Client | undefined;
  let writer: pg.Client | undefined;
  spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  execFileSync("docker", [
    "run", "--rm", "-d", "--network", "bridge", "-p", "127.0.0.1::5432", "-e", `POSTGRES_PASSWORD=${passwords.owner}`,
    "-v", `${join(root, "infra/db")}:/migrations:ro`, "-v", `${join(root, "infra/compose/migrate.sh")}:/opt/catizen-migrate.sh:ro`,
    "--name", name, image,
  ], { stdio: "ignore" });
  try {
    let mappedPort = "";
    for (let attempt = 0; attempt < 120 && !mappedPort; attempt++) {
      try { mappedPort = execFileSync("docker", ["port", name, "5432/tcp"], { encoding: "utf8" }).trim().split(":").at(-1) ?? ""; }
      catch { await delay(250); }
      if (mappedPort) {
        const logs = execFileSync("docker", ["logs", name], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        if (!logs.includes("PostgreSQL init process complete; ready for start up.") || !logs.includes("database system is ready to accept connections")) {
          mappedPort = "";
          await delay(250);
        }
      }
    }
    assert.ok(mappedPort, "throwaway Postgres became ready");
    const ownerUrl = `postgres://postgres:${passwords.owner}@127.0.0.1:${mappedPort}/postgres`;
    for (let attempt = 0; attempt < 80 && !owner; attempt++) {
      const candidate = new pg.Client({ connectionString: ownerUrl });
      try { await candidate.connect(); await candidate.query("SELECT 1"); owner = candidate; }
      catch { await candidate.end().catch(() => undefined); await delay(100); }
    }
    assert.ok(owner, "Postgres accepts TCP connections");

    // Apply the real migrator inside the container so the writer grants in migrate.sh are exercised.
    const migrated = execFileSync("docker", [
      "exec", "-e", "PGHOST=/var/run/postgresql", "-e", "PGUSER=postgres", "-e", "PGDATABASE=postgres",
      "-e", `PGPASSWORD=${passwords.owner}`, "-e", `CATIZEN_READER_PASSWORD=${passwords.reader}`,
      "-e", `CATIZEN_API_WRITER_PASSWORD=${passwords.writer}`, "-e", `CATIZEN_WORKER_PASSWORD=${passwords.worker}`,
      name, "sh", "/opt/catizen-migrate.sh",
    ], { encoding: "utf8" });
    assert.match(migrated, /apply 006_fix_sync\.sql/);
    assert.match(migrated, /api writer role ready/);

    const [{ id: orgA }, { id: orgB }] = (await owner.query("INSERT INTO catizen.organizations(slug) VALUES($1),($2) RETURNING id", [`fix-a-${name}`, `fix-b-${name}`])).rows;
    const users = (await owner.query("INSERT INTO catizen.users(subject) VALUES($1),($2),($3),($4) RETURNING id", [`m-${name}`, `r-${name}`, `n-${name}`, `b-${name}`])).rows.map((row) => row.id as string);
    const [member, reviewer, noFixUser, userB] = users as [string, string, string, string];
    await owner.query("INSERT INTO catizen.memberships(org_id,user_id,role) VALUES($1,$2,'member'),($1,$3,'reviewer'),($1,$4,'member'),($5,$6,'member')",
      [orgA, member, reviewer, noFixUser, orgB, userB]);
    const tokenRows: [string, string, string, string[]][] = [
      [tokens.write, member, orgA, ["fixes:read", "fixes:write"]],
      [tokens.reviewer, reviewer, orgA, ["fixes:read", "fixes:write"]],
      [tokens.noFix, noFixUser, orgA, ["read"]],
      [tokens.orgB, userB, orgB, ["fixes:read", "fixes:write"]],
      [tokens.disabled, member, orgA, ["fixes:read", "fixes:write"]],
    ];
    for (const [token, user, org, scopes] of tokenRows) {
      await owner.query("INSERT INTO catizen.api_tokens(token_hash,user_id,org_id,scopes) VALUES($1,$2,$3,$4)", [hash(token), user, org, scopes]);
    }
    const writerUrl = `postgres://catizen_api_writer:${passwords.writer}@127.0.0.1:${mappedPort}/postgres`;
    writer = new pg.Client({ connectionString: writerUrl });
    await writer.connect();

    const baseEnv = { ...process.env } as Record<string, string>;
    delete baseEnv.CATIZEN_API_WRITES;
    delete baseEnv.CATIZEN_REGISTRY_SIGNING_KEY_FILE;
    delete baseEnv.CATIZEN_FIX_SYNC;
    async function startApi(extra: Record<string, string>) {
      const listener = createServer();
      await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
      const port = (listener.address() as { port: number }).port;
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      const child = spawn(process.execPath, [serverPath], {
        cwd: root,
        env: { ...baseEnv, CATIZEN_DATABASE_URL: writerUrl, CATIZEN_API_HOST: "127.0.0.1", CATIZEN_API_PORT: String(port), ...extra },
        stdio: ["ignore", "ignore", "pipe"],
      });
      started.push(child);
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      const base = `http://127.0.0.1:${port}`;
      for (let attempt = 0; attempt < 100; attempt++) {
        try { if ((await fetch(base + "/healthz")).status === 200) return base; } catch { /* not listening yet */ }
        await delay(100);
      }
      assert.fail(`API did not become ready: ${stderr}`);
    }
    async function call(base: string, method: "GET" | "POST", path: string, token?: string, body?: unknown) {
      const response = await fetch(base + path, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
    }

    // Fix sync must work with writes and the signing key disabled.
    const api = await startApi({ CATIZEN_FIX_SYNC: "1" });
    const disabled = await startApi({});

    assert.equal((await call(api, "GET", "/api/v1/fixes")).status, 401);
    assert.equal((await call(api, "POST", "/api/v1/fixes", undefined, saveOf(randomUUID(), fixOf("anon")))).status, 401);
    const noScope = await call(api, "POST", "/api/v1/fixes", tokens.noFix, saveOf(randomUUID(), fixOf("no scope")));
    assert.equal(noScope.status, 403);
    assert.equal((await call(api, "GET", "/api/v1/fixes", tokens.noFix)).status, 403);

    // Disabled instances answer 503 before any authentication or write gate.
    assert.equal((await call(disabled, "GET", "/api/v1/fixes", tokens.write)).body.code, "FIX_SYNC_DISABLED");
    assert.equal((await call(disabled, "POST", "/api/v1/fixes", tokens.write, saveOf(randomUUID(), fixOf("disabled")))).body.code, "FIX_SYNC_DISABLED");

    const e1 = randomUUID(), e2 = randomUUID(), e3 = randomUUID(), e4 = randomUUID(), e5 = randomUUID();
    const fixA = fixOf("Abort queued job");
    const idA = digestJson(fixA);
    const saveA = saveOf(e1, fixA);
    const first = await call(api, "POST", "/api/v1/fixes", tokens.write, saveA);
    assert.equal(first.status, 201);
    assert.deepEqual(first.body, { eventId: e1, sequence: "1", duplicate: false });

    const replay = await call(api, "POST", "/api/v1/fixes", tokens.write, saveA);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, { eventId: e1, sequence: "1", duplicate: true });

    const collision = await call(api, "POST", "/api/v1/fixes", tokens.write, saveOf(e1, fixOf("Different fix")));
    assert.equal(collision.status, 409);
    assert.equal(collision.body.code, "EVENT_CONFLICT");

    assert.equal((await call(api, "POST", "/api/v1/fixes", tokens.write, { ...saveOf(randomUUID(), fixA), id: digestJson(fixOf("Other")) })).body.code, "FIX_DIGEST_MISMATCH");
    assert.equal((await call(api, "POST", "/api/v1/fixes", tokens.write, { ...saveOf(randomUUID(), fixA), extra: true })).body.code, "INVALID_FIX_EVENT");
    const malformed = await fetch(api + "/api/v1/fixes", { method: "POST", headers: { authorization: `Bearer ${tokens.write}`, "content-type": "application/json" }, body: "{" });
    assert.equal(malformed.status, 400);

    // A second save of the same fix under a new eventId is kept in the feed; clients deduplicate.
    assert.equal((await call(api, "POST", "/api/v1/fixes", tokens.write, saveOf(e2, fixA))).body.sequence, "2");
    const missing = await call(api, "POST", "/api/v1/fixes", tokens.write, {
      eventId: randomUUID(), type: "outcome", id: idOf(fixOf("Unknown fix")), outcome: "helped",
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "FIX_NOT_FOUND");
    assert.equal((await call(api, "POST", "/api/v1/fixes", tokens.write, { eventId: e3, type: "outcome", id: idA, outcome: "helped" })).body.sequence, "3");
    assert.equal((await call(api, "POST", "/api/v1/fixes", tokens.write, { eventId: e4, type: "retire", id: idA, reason: "Superseded by the queue fix" })).body.sequence, "4");
    assert.equal((await call(api, "POST", "/api/v1/fixes", tokens.reviewer, { eventId: e5, type: "outcome", id: idA, outcome: "failed" })).body.sequence, "5");

    const feed = await call(api, "GET", "/api/v1/fixes", tokens.write);
    assert.equal(feed.status, 200);
    assert.deepEqual(feed.body.items.map((event: { eventId: string }) => event.eventId), [e1, e2, e3, e4, e5]);
    assert.deepEqual(feed.body.items[0], saveA);
    assert.deepEqual({ nextCursor: feed.body.nextCursor, hasMore: feed.body.hasMore }, { nextCursor: "5", hasMore: false });
    const tail = await call(api, "GET", "/api/v1/fixes?since=2", tokens.write);
    assert.deepEqual(tail.body.items.map((event: { eventId: string }) => event.eventId), [e3, e4, e5]);
    assert.equal(tail.body.nextCursor, "5");
    const empty = await call(api, "GET", "/api/v1/fixes?since=5", tokens.write);
    assert.deepEqual({ items: empty.body.items, nextCursor: empty.body.nextCursor, hasMore: empty.body.hasMore }, { items: [], nextCursor: "5", hasMore: false });
    for (const since of ["-1", "01", "", "1.5", "9223372036854775808"]) {
      assert.equal((await call(api, "GET", `/api/v1/fixes?since=${since}`, tokens.write)).body.code, "INVALID_CURSOR", since);
    }

    // Organization scope: the same eventId is independent in another organization.
    const orgBSave = await call(api, "POST", "/api/v1/fixes", tokens.orgB, saveA);
    assert.deepEqual(orgBSave.body, { eventId: e1, sequence: "1", duplicate: false });
    const orgBFeed = await call(api, "GET", "/api/v1/fixes", tokens.orgB);
    assert.deepEqual([orgBFeed.body.items.length, orgBFeed.body.nextCursor], [1, "1"]);
    assert.equal((await call(api, "GET", "/api/v1/fixes", tokens.write)).body.items.length, 5);

    // Concurrent duplicates: exactly one insert, and every response agrees on the sequence.
    const racing = randomUUID();
    const racingEvent = { eventId: racing, type: "outcome", id: idA, outcome: "helped" };
    const raced = await Promise.all(Array.from({ length: 10 }, () => call(api, "POST", "/api/v1/fixes", tokens.write, racingEvent)));
    assert.deepEqual(raced.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
    assert.equal(new Set(raced.map((r) => r.body.sequence)).size, 1);

    // Paging: 205 concurrent appends, returned in commit order, 100 per page.
    const posted = new Map<string, string>();
    const bulk = Array.from({ length: 205 }, (_, index) => saveOf(randomUUID(), fixOf(`bulk ${index}`)));
    for (let offset = 0; offset < bulk.length; offset += 20) {
      const responses = await Promise.all(bulk.slice(offset, offset + 20).map((event) => call(api, "POST", "/api/v1/fixes", tokens.write, event)));
      responses.forEach((response, index) => {
        assert.equal(response.status, 201);
        posted.set(bulk[offset + index]!.eventId, response.body.sequence);
      });
    }
    const sequences = [...posted.values()].map(Number).sort((a, b) => a - b);
    // Sequence 6 is the racing outcome, so the bulk saves occupy 7 through 211.
    assert.deepEqual(sequences, Array.from({ length: 205 }, (_, index) => 7 + index));
    const seen: string[] = [];
    let cursor = "5";
    const pageSizes: number[] = [];
    for (let page = 0; page < 5; page++) {
      const result = await call(api, "GET", `/api/v1/fixes?since=${cursor}`, tokens.write);
      assert.equal(result.status, 200);
      pageSizes.push(result.body.items.length);
      seen.push(...result.body.items.map((event: { eventId: string }) => event.eventId));
      cursor = result.body.nextCursor;
      if (!result.body.hasMore) break;
    }
    assert.deepEqual(pageSizes, [100, 100, 6]);
    assert.equal(cursor, "211");
    assert.equal(seen[0], racing);
    const bulkSeen = seen.slice(1);
    assert.deepEqual(bulkSeen, bulk.map((event) => event.eventId).sort((a, b) => Number(posted.get(a)) - Number(posted.get(b))));
    assert.equal(new Set(seen).size, seen.length);

    const integrationOrg = (await owner.query("INSERT INTO catizen.organizations(slug) VALUES($1) RETURNING id", [`mcp-${name}`])).rows[0]!.id;
    const integrationTokens = [secret(), secret()] as const;
    for (const [index, user] of [member, reviewer].entries()) {
      await owner.query("INSERT INTO catizen.memberships(org_id,user_id,role) VALUES($1,$2,'member')", [integrationOrg, user]);
      await owner.query("INSERT INTO catizen.api_tokens(token_hash,user_id,org_id,scopes) VALUES($1,$2,$3,$4)",
        [hash(integrationTokens[index]!), user, integrationOrg, ["fixes:read", "fixes:write"]]);
    }
    await verifyPackagedFixSync(api, ...integrationTokens, tokens.orgB);

    // Append-only storage: even the owner cannot rewrite history through a trigger-protected row.
    await assert.rejects(owner.query("UPDATE catizen.fix_events SET event_type='retire' WHERE sequence=1"), { code: "55000" });
    await assert.rejects(writer.query("DELETE FROM catizen.fix_events"), { code: "42501" });
    await assert.rejects(writer.query("UPDATE catizen.fix_events SET payload='{}'::jsonb"), { code: "42501" });
  } finally {
    for (const child of started) child.kill();
    await writer?.end().catch(() => undefined);
    await owner?.end().catch(() => undefined);
    spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  }
});
