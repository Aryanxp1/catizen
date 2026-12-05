import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import pg from "pg";
import { digestJson } from "@catizen/protocol";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const image = "pgvector/pgvector@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd";
const hash = (value: string) => createHash("sha256").update(value).digest();

test("real API enforces sharing safety, org isolation, auth scopes, device codes, and request limits", { timeout: 240_000 }, async () => {
  const name = "catizen-sharing-" + randomBytes(5).toString("hex");
  const secret = () => randomBytes(24).toString("hex");
  const passwords = { reader: secret(), writer: secret(), worker: secret(), owner: secret() };
  const children: ChildProcess[] = [];
  let owner: pg.Client | undefined;
  spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  execFileSync("docker", ["run", "--rm", "-d", "--network", "bridge", "-p", "127.0.0.1::5432", "-e", "POSTGRES_PASSWORD=" + passwords.owner,
    "-v", join(root, "infra/db") + ":/migrations:ro", "-v", join(root, "infra/compose/migrate.sh") + ":/opt/catizen-migrate.sh:ro", "--name", name, image], { stdio: "ignore" });
  try {
    let mappedPort = "";
    for (let attempt = 0; attempt < 120 && !mappedPort; attempt++) {
      try { mappedPort = execFileSync("docker", ["port", name, "5432/tcp"], { encoding: "utf8" }).trim().split(":").at(-1) ?? ""; } catch { await delay(250); }
      if (mappedPort) {
        const logs = execFileSync("docker", ["logs", name], { encoding: "utf8" });
        if (!logs.includes("PostgreSQL init process complete; ready for start up.") || !logs.includes("database system is ready to accept connections")) { mappedPort = ""; await delay(250); }
      }
    }
    assert.ok(mappedPort, "temporary Postgres becomes ready");
    const ownerUrl = "postgres://postgres:" + passwords.owner + "@127.0.0.1:" + mappedPort + "/postgres";
    for (let attempt = 0; attempt < 80 && !owner; attempt++) {
      const candidate = new pg.Client({ connectionString: ownerUrl });
      try { await candidate.connect(); await candidate.query("SELECT 1"); owner = candidate; }
      catch { await candidate.end().catch(() => undefined); await delay(100); }
    }
    assert.ok(owner, "Postgres accepts TCP connections");
    execFileSync("docker", ["exec", "-e", "PGHOST=/var/run/postgresql", "-e", "PGUSER=postgres", "-e", "PGDATABASE=postgres", "-e", "PGPASSWORD=" + passwords.owner,
      "-e", "CATIZEN_READER_PASSWORD=" + passwords.reader, "-e", "CATIZEN_API_WRITER_PASSWORD=" + passwords.writer, "-e", "CATIZEN_WORKER_PASSWORD=" + passwords.worker, name, "sh", "/opt/catizen-migrate.sh"], { encoding: "utf8" });

    const probe = createServer(); await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port; await new Promise<void>((resolve) => probe.close(() => resolve()));
    const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const api = spawn(process.execPath, [fileURLToPath(new URL("../src/server.ts", import.meta.url))], {
      cwd: root, env: { ...process.env, CATIZEN_DATABASE_URL: "postgres://catizen_api_writer:" + passwords.writer + "@127.0.0.1:" + mappedPort + "/postgres",
        CATIZEN_API_HOST: "127.0.0.1", CATIZEN_API_PORT: String(port), CATIZEN_API_WRITES: "1", CATIZEN_FIX_SYNC: "1", CATIZEN_SELF_SERVE_AUTH: "1", CATIZEN_REGISTRY_SIGNING_KEY_PEM: pem, CATIZEN_QUIET_LOGS: "1" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    children.push(api);
    let stderr = ""; api.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const base = "http://127.0.0.1:" + port;
    let ready = false;
    for (let attempt = 0; attempt < 100 && !ready; attempt++) { try { ready = (await fetch(base + "/healthz")).status === 200; } catch { await delay(100); } }
    assert.ok(ready, "API started against migrated Postgres: " + stderr);

    const call = async (path: string, options: { method?: string; body?: unknown; raw?: string; session?: string; token?: string } = {}) => {
      const headers: Record<string, string> = {};
      if (options.body !== undefined || options.raw !== undefined) headers["content-type"] = "application/json";
      if (options.session) headers["x-catizen-session"] = options.session;
      if (options.token) headers.authorization = "Bearer " + options.token;
      const response = await fetch(base + path, { method: options.method ?? (options.body !== undefined || options.raw !== undefined ? "POST" : "GET"), headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : options.raw !== undefined ? { body: options.raw } : {}) });
      const text = await response.text();
      let body: any = {};
      try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
      return { status: response.status, body, text };
    };
    const register = async (kind: "personal" | "team", suffix: string) => {
      const email = suffix + "-" + randomBytes(4).toString("hex") + "@example.test";
      const result = await call("/api/v1/auth/register", { body: { email, password: "safe-test-password", orgKind: kind } });
      assert.equal(result.status, 201, result.text);
      return { session: result.body.sessionToken as string, org: result.body.organizations[0] as any, userId: result.body.user.id as string, email };
    };
    const personal = await register("personal", "personal");
    const team = await register("team", "team");
    assert.equal(personal.org.kind, "personal"); assert.equal(personal.org.shareFixesToCommunity, true);
    assert.equal(team.org.kind, "team"); assert.equal(team.org.shareFixesToCommunity, false);

    const getDevice = async (session: string, orgId: string) => {
      const started = await call("/api/v1/auth/device/start", { body: {} }); assert.equal(started.status, 201);
      assert.equal((await call("/api/v1/auth/device/approve", { body: { userCode: started.body.userCode, orgId } })).status, 401, "logged-out approval denied");
      assert.equal((await call("/api/v1/auth/device/approve", { body: { userCode: started.body.userCode, orgId }, session })).status, 200);
      const polled = await call("/api/v1/auth/device/poll", { body: { deviceCode: started.body.deviceCode } }); assert.equal(polled.status, 200);
      return { token: polled.body.token as string, deviceCode: started.body.deviceCode as string, userCode: started.body.userCode as string };
    };
    const personalToken = await getDevice(personal.session, personal.org.id);
    const teamToken = await getDevice(team.session, team.org.id);
    const makeFix = (title: string, detail: string) => {
      const fix = { title, symptom: detail, context: "Node.js worker", rootCause: "A missing guard", resolution: "Add a guard before retrying", verification: { check: "node --test", outcome: "passed" } };
      return { eventId: randomUUID(), type: "save", id: digestJson(fix), createdAt: new Date().toISOString(), fix };
    };
    const cleanMarker = "clean-" + randomBytes(5).toString("hex");
    const clean = makeFix("Clean retry fix " + cleanMarker, "Retry duplicated work " + cleanMarker);
    assert.equal((await call("/api/v1/fixes", { body: clean, token: personalToken.token })).status, 201);
    const listing = await call("/api/v1/community/fixes?q=" + cleanMarker);
    assert.equal(listing.status, 200); assert.equal(listing.body.filtered, 1);
    assert.equal(listing.body.items[0].repo, "community");
    const publicFix = JSON.stringify(listing.body.items[0]);
    assert.doesNotMatch(publicFix, /source_org_id|sourceOrgId|orgId|userId|email|@/i);
    for (const identifier of [personal.org.id, personal.userId, personal.email]) assert.equal(publicFix.includes(identifier), false);

    const unsafeValues = ["alice@corp.example", "AKIAIOSFODNN7EXAMPLE", "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890", "-----BEGIN PRIVATE KEY-----\\nredacted\\n-----END PRIVATE KEY-----", "/home/alice/private-repo", "db01.corp.internal"];
    for (const value of unsafeValues) {
      const marker = "unsafe-" + randomBytes(4).toString("hex");
      assert.equal((await call("/api/v1/fixes", { body: makeFix("Safety check " + marker, value + " " + marker), token: personalToken.token })).status, 201);
      assert.equal((await call("/api/v1/community/fixes?q=" + marker)).body.filtered, 0, "unsafe fix is kept private");
    }

    const teamMarker = "team-private-" + randomBytes(4).toString("hex");
    const teamFix = makeFix("Private team fix " + teamMarker, "Team detail " + teamMarker);
    assert.equal((await call("/api/v1/fixes", { body: teamFix, token: teamToken.token })).status, 201);
    assert.equal((await call("/api/v1/community/fixes?q=" + teamMarker)).body.filtered, 0);
    assert.equal((await call("/api/v1/auth/org-sharing", { body: { orgId: team.org.id, shareFixesToCommunity: true }, session: team.session })).status, 200);
    const [{ id: memberId }] = (await owner!.query("INSERT INTO catizen.users(subject) VALUES($1) RETURNING id", ["sharing-member-" + name])).rows;
    await owner!.query("INSERT INTO catizen.memberships(org_id,user_id,role) VALUES($1,$2,'member')", [team.org.id, memberId]);
    const memberSession = "imns_" + randomBytes(24).toString("base64url");
    await owner!.query("INSERT INTO catizen.user_sessions(token_hash,user_id,active_org_id,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [hash(memberSession), memberId, team.org.id]);
    assert.equal((await call("/api/v1/auth/org-sharing", { body: { orgId: team.org.id, shareFixesToCommunity: false }, session: memberSession })).status, 403);
    const sharedMarker = "team-shared-" + randomBytes(4).toString("hex");
    assert.equal((await call("/api/v1/fixes", { body: makeFix("Shared team fix " + sharedMarker, "Approved shared detail " + sharedMarker), token: teamToken.token })).status, 201);
    assert.equal((await call("/api/v1/community/fixes?q=" + sharedMarker)).body.filtered, 1);

    const lowScope = await call("/api/v1/tokens", { body: { label: "read only", scopes: ["read", "fixes:read"] }, session: personal.session });
    assert.equal(lowScope.status, 201);
    assert.equal((await call("/api/v1/fixes", { body: makeFix("Denied write", "not allowed"), token: lowScope.body.token })).status, 403);
    assert.equal((await call("/api/v1/tokens/" + lowScope.body.item.id + "/revoke", { body: {}, session: personal.session })).status, 200);
    assert.equal((await call("/api/v1/auth/whoami", { token: lowScope.body.token })).status, 401);

    // NET-03/04 + cold-start: rejected transfers are recorded apart from the feed, aggregated per fix, and
    // a larger page limit returns the library in one response.
    const transfer = { eventId: randomUUID(), id: clean.id, reason: "missing_prerequisite", environment: "python" };
    assert.equal((await call("/api/v1/fixes/transfers", { body: transfer, token: personalToken.token })).status, 201);
    assert.equal((await call("/api/v1/fixes/transfers", { body: transfer, token: personalToken.token })).status, 200, "transfer reports are idempotent");
    assert.equal((await call("/api/v1/fixes/transfers", { body: { ...transfer, eventId: randomUUID(), reason: "bogus" }, token: personalToken.token })).status, 422);
    assert.equal((await call("/api/v1/fixes/transfers", { body: { ...transfer, eventId: randomUUID() }, token: teamToken.token })).status, 404, "transfer reports are org-scoped");
    const aggregate = await call("/api/v1/fixes?limit=500&transfers=1", { token: personalToken.token });
    assert.equal(aggregate.status, 200, aggregate.text);
    assert.deepEqual(aggregate.body.transfers, [{ id: clean.id, reasons: { missing_prerequisite: 1 } }]);
    assert.ok(aggregate.body.items.length >= 1);
    assert.equal((await call("/api/v1/fixes", { token: personalToken.token })).body.transfers, undefined, "legacy clients see the unchanged feed shape");
    assert.equal((await call("/api/v1/fixes?limit=501", { token: personalToken.token })).status, 422);

    // NET-06: the exploration ledger lets teammates skip schedules already explored, scoped per organization.
    const scenarioKey = randomBytes(16).toString("hex");
    const scheduleDigests = [digestJson({ s: 1 }), digestJson({ s: 2 })];
    const ledgerPush = await call("/api/v1/exploration/" + scenarioKey, { body: { schedules: scheduleDigests, signatures: [digestJson({ v: "stale" })] }, token: personalToken.token });
    assert.equal(ledgerPush.status, 200, ledgerPush.text); assert.equal(ledgerPush.body.accepted, 3);
    assert.equal((await call("/api/v1/exploration/" + scenarioKey, { body: { schedules: scheduleDigests }, token: personalToken.token })).body.accepted, 0, "marks are idempotent");
    const ledger = await call("/api/v1/exploration/" + scenarioKey, { token: personalToken.token });
    assert.deepEqual([...ledger.body.schedules].sort(), [...scheduleDigests].sort());
    assert.equal(ledger.body.signatures.length, 1);
    assert.deepEqual((await call("/api/v1/exploration/" + scenarioKey, { token: teamToken.token })).body, { schedules: [], signatures: [] });
    assert.equal((await call("/api/v1/exploration/" + scenarioKey, { body: { schedules: ["nope"] }, token: personalToken.token })).status, 422);

    // MEM-06: repository immunity state syncs within an organization, keeps the newest evidence, and stays isolated.
    const repoKey = randomBytes(16).toString("hex");
    const immunityEntry = (verifiedAt: string, command = ["npm", "test"]) => ({
      digest: "sha256:" + "a".repeat(64), state: "protected", watchPaths: ["src/cache.ts"],
      environment: { runtime: "node24", dependencyHash: "sha256:" + "b".repeat(64) },
      check: { command, testPaths: ["test/cache.test.ts"] },
      cachedEvidence: { sourceHash: "s", envHash: "e", artifactDigest: "sha256:" + "a".repeat(64), status: "PASS", verifiedAt, outputDigest: "o" },
    });
    const pushed = await call("/api/v1/immunity/" + repoKey, { body: { entries: [immunityEntry("2026-12-05T10:00:00.000Z")] }, token: personalToken.token });
    assert.equal(pushed.status, 200, pushed.text); assert.equal(pushed.body.accepted, 1);
    const stale = await call("/api/v1/immunity/" + repoKey, { body: { entries: [immunityEntry("2026-12-01T10:00:00.000Z", ["rm", "-rf", "/"])] }, token: personalToken.token });
    assert.equal(stale.body.accepted, 0, "older evidence never overwrites newer shared state");
    const pulled = await call("/api/v1/immunity/" + repoKey, { token: personalToken.token });
    assert.equal(pulled.status, 200); assert.deepEqual(pulled.body.entries[0].check.command, ["npm", "test"]);
    assert.deepEqual((await call("/api/v1/immunity/" + repoKey, { token: teamToken.token })).body.entries, [], "immunity state is org-scoped");
    assert.equal((await call("/api/v1/immunity/not-a-key", { token: personalToken.token })).status, 422);
    assert.equal((await call("/api/v1/immunity/" + repoKey, { body: { entries: [{ digest: "x", state: "bogus", watchPaths: [] }] }, token: personalToken.token })).status, 422);
    assert.equal((await call("/api/v1/immunity/" + repoKey)).status, 401);

    const ownFeed = await call("/api/v1/fixes?orgId=" + encodeURIComponent(team.org.id), { token: personalToken.token });
    assert.equal(ownFeed.status, 200); assert.equal(JSON.stringify(ownFeed.body).includes(teamMarker), false);
    const otherFixId = teamFix.id as string;
    for (const event of [
      { eventId: randomUUID(), type: "outcome", id: otherFixId, outcome: "helped" },
      { eventId: randomUUID(), type: "retire", id: otherFixId, reason: "Not in this organization" },
    ]) {
      const rejected = await call("/api/v1/fixes", { body: event, token: personalToken.token });
      assert.equal(rejected.status, 404, rejected.text); assert.doesNotMatch(rejected.text, /Team detail|team-private/i);
    }
    const forged = await call("/api/v1/fixes", { body: { eventId: teamFix.eventId, type: "retire", id: otherFixId, reason: "forged" }, token: personalToken.token });
    assert.ok([404, 409].includes(forged.status), forged.text); assert.doesNotMatch(forged.text, /Team detail|team-private/i);

    const denied = await call("/api/v1/auth/device/start", { body: {} });
    assert.equal((await call("/api/v1/auth/device/approve", { body: { userCode: denied.body.userCode, approve: false }, session: personal.session })).status, 200);
    assert.equal((await call("/api/v1/auth/device/poll", { body: { deviceCode: denied.body.deviceCode } })).status, 403);
    const expired = await call("/api/v1/auth/device/start", { body: {} });
    await owner!.query("UPDATE catizen.device_authorizations SET expires_at=now()-interval '1 second' WHERE device_code_hash=$1", [hash(expired.body.deviceCode)]);
    assert.equal((await call("/api/v1/auth/device/poll", { body: { deviceCode: expired.body.deviceCode } })).status, 400);
    const consumed = await call("/api/v1/auth/device/start", { body: {} });
    assert.equal((await call("/api/v1/auth/device/approve", { body: { userCode: consumed.body.userCode }, session: personal.session })).status, 200);
    assert.equal((await call("/api/v1/auth/device/poll", { body: { deviceCode: consumed.body.deviceCode } })).status, 200);
    assert.equal((await call("/api/v1/auth/device/poll", { body: { deviceCode: consumed.body.deviceCode } })).status, 410);

    const malformed = await call("/api/v1/fixes", { raw: "{bad", token: personalToken.token });
    assert.equal(malformed.status, 400); assert.equal(malformed.body.code, "INVALID_JSON");
    const oversized = await call("/api/v1/fixes", { raw: JSON.stringify({ padding: "x".repeat(1024 * 1024) }), token: personalToken.token });
    assert.equal(oversized.status, 413);
    assert.doesNotMatch(malformed.text + oversized.text, /stack|at \/.*\.ts:/i);
  } finally {
    for (const child of children) child.kill("SIGTERM");
    await owner?.end().catch(() => undefined);
    spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  }
});
