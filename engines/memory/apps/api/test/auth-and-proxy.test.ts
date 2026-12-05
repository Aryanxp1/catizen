import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import pg from "pg";
import { digestJson } from "@catizen/protocol";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const serverPath = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const image = "pgvector/pgvector@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd";
const hashToken = (token: string) => createHash("sha256").update(token).digest();

test("self-serve auth, token revocation, hosted SIE proxy, migrations and telemetry", { timeout: 240_000 }, async () => {
  const name = `catizen-auth-test-${randomBytes(5).toString("hex")}`;
  const secret = () => randomBytes(24).toString("hex");
  const passwords = { reader: secret(), writer: secret(), worker: secret(), owner: secret() };
  const children: ChildProcess[] = [];
  let owner: pg.Client | undefined, oauth: ReturnType<typeof createHttpServer> | undefined, sie: ReturnType<typeof createHttpServer> | undefined;
  spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  execFileSync("docker", ["run", "--rm", "-d", "--network", "bridge", "-p", "127.0.0.1::5432", "-e", `POSTGRES_PASSWORD=${passwords.owner}`,
    "-v", `${join(root, "infra/db")}:/migrations:ro`, "-v", `${join(root, "infra/compose/migrate.sh")}:/opt/catizen-migrate.sh:ro`, "--name", name, image], { stdio: "ignore" });
  try {
    let mappedPort = "";
    for (let attempt = 0; attempt < 120 && !mappedPort; attempt++) {
      try { mappedPort = execFileSync("docker", ["port", name, "5432/tcp"], { encoding: "utf8" }).trim().split(":").at(-1) ?? ""; } catch { await delay(250); }
      if (mappedPort) {
        const logs = execFileSync("docker", ["logs", name], { encoding: "utf8" });
        if (!logs.includes("PostgreSQL init process complete; ready for start up.") || !logs.includes("database system is ready to accept connections")) { mappedPort = ""; await delay(250); }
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
    const migrationOutput = execFileSync("docker", ["exec", "-e", "PGHOST=/var/run/postgresql", "-e", "PGUSER=postgres", "-e", "PGDATABASE=postgres", "-e", `PGPASSWORD=${passwords.owner}`, "-e", `CATIZEN_READER_PASSWORD=${passwords.reader}`, "-e", `CATIZEN_API_WRITER_PASSWORD=${passwords.writer}`, "-e", `CATIZEN_WORKER_PASSWORD=${passwords.worker}`, name, "sh", "/opt/catizen-migrate.sh"], { encoding: "utf8" });
    assert.match(migrationOutput, /apply 007_auth_tokens\.sql/);
    assert.match(migrationOutput, /apply 008_device_auth_and_org_sharing\.sql/);
    for (let i = 0; i < 2; i++) {
      const result = execFileSync(process.execPath, [join(root, "infra/db/migrate.mjs")], { cwd: root, encoding: "utf8", env: { ...process.env, CATIZEN_DATABASE_URL: ownerUrl } });
      assert.match(result, /migrations applied in this run: 0/);
      assert.match(result, /skip 007_auth_tokens\.sql/);
      assert.match(result, /skip 008_device_auth_and_org_sharing\.sql/);
    }

    let sieAuth = "", sieBody = Buffer.alloc(0), sieType = "", sieRequests = 0;
    sie = createHttpServer((req, res) => {
      const chunks: Buffer[] = []; req.on("data", (c: Buffer) => chunks.push(c)); req.on("end", () => {
        if (req.url !== "/healthz") sieRequests += 1;
        sieAuth = req.headers.authorization ?? ""; sieType = req.headers["content-type"] ?? ""; sieBody = Buffer.concat(chunks);
        if (req.url === "/healthz") { res.writeHead(200).end("ok"); return; }
        if (req.method === "GET") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ model: req.url })); return; }
        res.writeHead(200, { "content-type": "application/msgpack" }).end(Buffer.from([0x81, 0xa1, 0x78, 0x01]));
      });
    });
    await new Promise<void>((resolve) => sie!.listen(0, "127.0.0.1", resolve));
    const siePort = (sie.address() as { port: number }).port;

    oauth = createHttpServer((req, res) => {
      if (req.url === "/login/oauth/access_token") { req.resume(); res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "mock-access" })); }
      else if (req.url === "/user") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: 74123, login: "mockuser", name: "Mock User", email: "mock@example.test" })); }
      else { res.writeHead(404).end(); }
    });
    await new Promise<void>((resolve) => oauth!.listen(0, "127.0.0.1", resolve));
    const oauthPort = (oauth.address() as { port: number }).port;

    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const portProbe = createNetServer(); await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
    const apiPort = (portProbe.address() as { port: number }).port; await new Promise<void>((resolve) => portProbe.close(() => resolve()));
    const baseEnv = { ...process.env } as Record<string, string>;
    for (const key of ["CATIZEN_API_WRITES", "CATIZEN_REGISTRY_SIGNING_KEY_FILE", "CATIZEN_SELF_SERVE_AUTH", "CATIZEN_SIE_PROXY", "CATIZEN_SIE_CACHE", "SIE_BASE_URL", "SIE_API_KEY", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "CATIZEN_GITHUB_OAUTH_BASE_URL", "CATIZEN_GITHUB_API_BASE_URL"]) delete baseEnv[key];
    const writerUrl = `postgres://catizen_api_writer:${passwords.writer}@127.0.0.1:${mappedPort}/postgres`;
    const api = spawn(process.execPath, [serverPath], { cwd: root, env: { ...baseEnv, CATIZEN_DATABASE_URL: writerUrl, CATIZEN_API_HOST: "127.0.0.1", CATIZEN_API_PORT: String(apiPort), CATIZEN_API_WRITES: "1", CATIZEN_REGISTRY_SIGNING_KEY_PEM: pem, CATIZEN_FIX_SYNC: "1", CATIZEN_SELF_SERVE_AUTH: "1", CATIZEN_SIE_PROXY: "1", SIE_BASE_URL: `http://127.0.0.1:${siePort}`, SIE_API_KEY: "mock-upstream-key", GITHUB_CLIENT_ID: "mock-id", GITHUB_CLIENT_SECRET: "mock-secret", CATIZEN_GITHUB_OAUTH_BASE_URL: `http://127.0.0.1:${oauthPort}`, CATIZEN_GITHUB_API_BASE_URL: `http://127.0.0.1:${oauthPort}`, CATIZEN_QUIET_LOGS: "1" }, stdio: ["ignore", "ignore", "pipe"] });
    children.push(api); let stderr = ""; api.stderr?.on("data", (c: Buffer) => { stderr += c.toString(); });
    const base = `http://127.0.0.1:${apiPort}`;
    for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/healthz")).status === 200) break; } catch { /* wait for boot */ } await delay(100); }
    assert.equal((await fetch(base + "/healthz")).status, 200, stderr);
    const call = async (path: string, method = "GET", body?: unknown, session?: string, token?: string) => {
      const r = await fetch(base + path, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(session ? { "x-catizen-session": session } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await r.text(); return { response: r, status: r.status, body: text ? JSON.parse(text) as any : {} };
    };

    const registered = await call("/api/v1/auth/register", "POST", { email: `Test-${name}@example.test`, password: "password-123", displayName: "Test User" });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    const session = registered.body.sessionToken as string;
    const personalOrgId = registered.body.activeOrgId as string;
    assert.equal(registered.body.organizations[0].kind, "personal");
    assert.equal(registered.body.organizations[0].shareFixesToCommunity, true);
    assert.match(pem, /BEGIN PRIVATE KEY/); // Server boot confirms PEM env loading while write routes are enabled.
    const login = await call("/api/v1/auth/login", "POST", { email: `test-${name}@example.test`, password: "password-123" }); assert.equal(login.status, 200);
    const me = await call("/api/v1/auth/me", "GET", undefined, session); assert.equal(me.status, 200, `${JSON.stringify(me.body)} ${stderr}`);
    const org = await call("/api/v1/orgs", "POST", { slug: `extra-${name}`, kind: "team" }, session); assert.equal(org.status, 201);
    const teamOrgId = org.body.org.id as string;
    assert.equal(org.body.org.kind, "team");
    assert.equal(org.body.org.shareFixesToCommunity, false);
    assert.equal((await call("/api/v1/auth/active-org", "POST", { orgId: personalOrgId }, session)).status, 200);

    // Browser device login flow (gh auth login style) + org selection + single-use poll + whoami + revoke-self
    const devStart = await call("/api/v1/auth/device/start", "POST", { clientLabel: "CLI (integration-box)" });
    assert.equal(devStart.status, 201, JSON.stringify(devStart.body));
    assert.ok(devStart.body.deviceCode && devStart.body.userCode);
    const pendingPoll = await call("/api/v1/auth/device/poll", "POST", { deviceCode: devStart.body.deviceCode });
    assert.equal(pendingPoll.status, 202);
    const devInspect = await call(`/api/v1/auth/device?code=${encodeURIComponent(devStart.body.userCode)}`, "GET", undefined, session);
    assert.equal(devInspect.status, 200);
    assert.equal(devInspect.body.status, "pending");
    const devApprove = await call("/api/v1/auth/device/approve", "POST", { userCode: devStart.body.userCode, orgId: personalOrgId, approve: true }, session);
    assert.equal(devApprove.status, 200, JSON.stringify(devApprove.body));
    const approvedPoll = await call("/api/v1/auth/device/poll", "POST", { deviceCode: devStart.body.deviceCode });
    assert.equal(approvedPoll.status, 200, JSON.stringify(approvedPoll.body));
    const cliToken = approvedPoll.body.token as string;
    assert.ok(cliToken.startsWith("imn_"));
    assert.equal(approvedPoll.body.org.id, personalOrgId);
    assert.equal(approvedPoll.body.org.kind, "personal");
    assert.equal(approvedPoll.body.org.shareFixesToCommunity, true);
    // Single-use check: second poll must fail with 410 Gone
    const replayPoll = await call("/api/v1/auth/device/poll", "POST", { deviceCode: devStart.body.deviceCode });
    assert.equal(replayPoll.status, 410);
    const whoami = await call("/api/v1/auth/whoami", "GET", undefined, undefined, cliToken);
    assert.equal(whoami.status, 200);
    assert.equal(whoami.body.org.id, personalOrgId);
    assert.equal(whoami.body.sieProxyEnabled, true);

    // Clean fix saved to Personal org (sharing ON) auto-publishes to community library
    const uniqueMarker = `marker-${randomBytes(4).toString("hex")}`;
    const cleanFixBody = {
      title: `Prevent duplicate retry ${uniqueMarker}`,
      symptom: `HTTP client retried non-idempotent POST on timeout ${uniqueMarker}`,
      context: "Node.js TypeScript HTTP client",
      rootCause: "Retry loop checked status code but did not restrict HTTP method to GET/HEAD",
      resolution: "Check method idempotency before scheduling retry backoff.",
      verification: { check: "npm test", outcome: "passed" as const },
    };
    const cleanFix = { eventId: randomUUID(), type: "save", id: digestJson(cleanFixBody), createdAt: new Date().toISOString(), fix: cleanFixBody };
    assert.equal((await call("/api/v1/fixes", "POST", cleanFix, undefined, cliToken)).status, 201);
    const communityClean = await call(`/api/v1/community/fixes?q=${uniqueMarker}`, "GET");
    assert.equal(communityClean.status, 200);
    assert.equal(communityClean.body.filtered, 1, "clean fix in personal org should auto-publish to community");
    assert.equal(communityClean.body.items[0].repo, "community");

    // Fix containing PII/email in Personal org is saved privately, NOT auto-published to community
    const piiMarker = `piimarker-${randomBytes(4).toString("hex")}`;
    const piiFixBody = {
      title: `Secret guard test ${piiMarker}`,
      symptom: `Failed for alice@corp.example.com ${piiMarker}`,
      context: "Auth middleware",
      rootCause: "Hardcoded email check",
      resolution: "Remove literal email check",
      verification: { check: "npm test", outcome: "passed" as const },
    };
    const piiFix = { eventId: randomUUID(), type: "save", id: digestJson(piiFixBody), createdAt: new Date().toISOString(), fix: piiFixBody };
    assert.equal((await call("/api/v1/fixes", "POST", piiFix, undefined, cliToken)).status, 201);
    const communityPii = await call(`/api/v1/community/fixes?q=${piiMarker}`, "GET");
    assert.equal(communityPii.body.filtered, 0, "fix containing email must NOT auto-publish to community");

    // Fix saved to Team org (sharing OFF by default) must stay private
    const teamDev = await call("/api/v1/auth/device/start", "POST", { clientLabel: "CLI (team-box)" });
    assert.equal((await call("/api/v1/auth/device/approve", "POST", { userCode: teamDev.body.userCode, orgId: teamOrgId, approve: true }, session)).status, 200);
    const teamPoll = await call("/api/v1/auth/device/poll", "POST", { deviceCode: teamDev.body.deviceCode });
    const teamCliToken = teamPoll.body.token as string;
    const teamMarker = `teammarker-${randomBytes(4).toString("hex")}`;
    const teamFixBody = {
      title: `Private team fix ${teamMarker}`,
      symptom: `Internal cache invalidation race ${teamMarker}`,
      context: "Postgres worker",
      rootCause: "Missing advisory lock",
      resolution: "Acquire transaction-scoped advisory lock before invalidation.",
      verification: { check: "npm test", outcome: "passed" as const },
    };
    const teamFix = { eventId: randomUUID(), type: "save", id: digestJson(teamFixBody), createdAt: new Date().toISOString(), fix: teamFixBody };
    assert.equal((await call("/api/v1/fixes", "POST", teamFix, undefined, teamCliToken)).status, 201);
    const communityTeam = await call(`/api/v1/community/fixes?q=${teamMarker}`, "GET");
    assert.equal(communityTeam.body.filtered, 0, "team org fix must stay private when sharing is off");

    // Org sharing toggle works and revoke-self invalidates CLI token immediately
    const toggled = await call("/api/v1/auth/org-sharing", "POST", { orgId: personalOrgId, shareFixesToCommunity: false }, session);
    assert.equal(toggled.status, 200);
    assert.equal(toggled.body.shareFixesToCommunity, false);
    assert.equal((await call("/api/v1/auth/token/revoke-self", "POST", {}, undefined, cliToken)).status, 200);
    assert.equal((await call("/api/v1/auth/whoami", "GET", undefined, undefined, cliToken)).status, 401);

    // Switch back to personal org for existing manual token & SIE proxy tests
    assert.equal((await call("/api/v1/auth/active-org", "POST", { orgId: personalOrgId }, session)).status, 200);
    const tokenCreate = await call("/api/v1/tokens", "POST", { label: "integration token", scopes: ["read", "fixes:read", "fixes:write", "inference:use"] }, session); assert.equal(tokenCreate.status, 201);
    const apiToken = tokenCreate.body.token as string, tokenId = tokenCreate.body.item.id as string;
    const listed = await call("/api/v1/tokens", "GET", undefined, session); assert.equal(listed.status, 200); assert.ok(!JSON.stringify(listed.body).includes(apiToken));
    const fixBody = { title: "A fix", symptom: "broken", context: "test", rootCause: "bad state", resolution: "repair it", verification: { check: "test", outcome: "passed" } };
    const fix = { eventId: randomUUID(), type: "save", id: digestJson(fixBody), createdAt: new Date().toISOString(), fix: fixBody };
    assert.equal((await call("/api/v1/fixes", "POST", fix, undefined, apiToken)).status, 201);
    const config = await call("/api/v1/sie/config", "GET", undefined, undefined, apiToken); assert.equal(config.status, 200);
    const getModel = await fetch(base + "/api/v1/sie/v1/models/org/model%20name", { headers: { authorization: `Bearer ${apiToken}` } }); assert.equal(getModel.status, 200); assert.equal(sieAuth, "Bearer mock-upstream-key");
    const binary = Buffer.from([0x81, 0xa1, 0x71, 0x01]);
    const encoded = await fetch(base + "/api/v1/sie/v1/encode/model/name", { method: "POST", headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/msgpack", accept: "application/msgpack" }, body: binary });
    assert.equal(encoded.status, 200); assert.equal(sieType, "application/msgpack"); assert.deepEqual(sieBody, binary); assert.equal(sieAuth, "Bearer mock-upstream-key");
    const timing = encoded.headers.get("server-timing") ?? "";
    assert.match(timing, /auth;dur=/); assert.match(timing, /sie;dur=/); assert.match(timing, /cache;desc=miss/); assert.match(timing, /total;dur=/);
    assert.equal(encoded.headers.get("x-catizen-sie-cache"), "MISS");
    const encodeUpstreamCalls = sieRequests;
    const encodedCached = await fetch(base + "/api/v1/sie/v1/encode/model/name", { method: "POST", headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/msgpack", accept: "application/msgpack" }, body: binary });
    assert.equal(encodedCached.status, 200);
    assert.equal(encodedCached.headers.get("x-catizen-sie-cache"), "HIT");
    assert.equal(sieRequests, encodeUpstreamCalls, "encode cache hit must not reach upstream");
    for (const operation of ["score", "extract"]) assert.equal((await fetch(base + `/api/v1/sie/v1/${operation}/model`, { method: "POST", headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" }, body: "{}" })).status, 200);
    const scoreBody = "{\"query\":\"cache\"}";
    const scoreFirst = await fetch(base + "/api/v1/sie/v1/score/cache-model", { method: "POST", headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" }, body: scoreBody });
    assert.equal(scoreFirst.status, 200);
    assert.equal(scoreFirst.headers.get("x-catizen-sie-cache"), "MISS");
    const scoreUpstreamCalls = sieRequests;
    const scoreSecond = await fetch(base + "/api/v1/sie/v1/score/cache-model", { method: "POST", headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" }, body: scoreBody });
    assert.equal(scoreSecond.status, 200);
    assert.equal(scoreSecond.headers.get("x-catizen-sie-cache"), "HIT");
    assert.equal(sieRequests, scoreUpstreamCalls, "score cache hit must not reach upstream");
    assert.equal((await call("/readyz")).status, 200);
    const metricsText = await (await fetch(base + "/metrics")).text();
    assert.match(metricsText, /catizen_http_requests_total/);
    assert.match(metricsText, /catizen_sie_proxy_upstream_duration_ms_sum\{operation="encode"\}/);
    assert.match(metricsText, /catizen_sie_proxy_upstream_duration_ms_count\{operation="encode"\}/);
    assert.match(metricsText, /catizen_sie_proxy_auth_duration_ms_sum\{operation="encode"\}/);
    assert.match(metricsText, /catizen_sie_proxy_cache_total\{operation="encode",result="hit"\} 1/);
    assert.match(metricsText, /catizen_sie_proxy_cache_total\{operation="score",result="hit"\} 1/);
    assert.ok((await fetch(base + "/healthz")).headers.get("x-request-id"));
    assert.equal((await call(`/api/v1/tokens/${tokenId}/revoke`, "POST", {}, session)).status, 200);
    assert.equal((await call("/api/v1/fixes", "GET", undefined, undefined, apiToken)).status, 401);

    const github = await call("/api/v1/auth/github/exchange", "POST", { code: "mock-code" }); assert.equal(github.status, 200, `${JSON.stringify(github.body)} ${stderr}`);
    assert.equal(github.body.user.githubLogin, "mockuser");
  } finally {
    for (const child of children) child.kill();
    await new Promise<void>((resolve) => oauth ? oauth.close(() => resolve()) : resolve());
    await new Promise<void>((resolve) => sie ? sie.close(() => resolve()) : resolve());
    await owner?.end().catch(() => undefined);
    spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  }
});
