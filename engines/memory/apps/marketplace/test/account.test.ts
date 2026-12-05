import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

// The marketplace runs as its own process against a mock of the shared auth API contract. Secrets are random per run.
// Every response is checked: session tokens and passwords never appear in bodies or locations, and raw API keys appear
// only in the one response that mints them.

const marketplaceEntry = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const PASSWORD = `pw-${randomBytes(12).toString("hex")}`;
const GITHUB_CODE = "gh-code-ok";
const GITHUB_AUTHORIZE = "https://github.example.test";
const EMAIL = `owner-${randomBytes(4).toString("hex")}@example.test`;
const SECRET_SESSIONS: string[] = [];
const MINTED_KEYS: string[] = [];

type Org = { id: string; slug: string; kind: "personal" | "team"; shareFixesToCommunity: boolean };
type DeviceAuth = { userCode: string; clientLabel: string; status: "pending" | "approved" | "denied"; orgId?: string };
type User = { id: string; email: string; password: string; displayName: string; githubLogin?: string; memberships: Map<string, string>; activeOrgId: string | null };
type Key = { id: string; orgId: string; label: string; tokenPrefix: string; raw: string; scopes: string[]; createdAt: string; lastUsedAt: string | null; revokedAt: string | null };
type Logged = { method: string; path: string; session: string | undefined; body: unknown };

// --- Mock API implementing the shared contract -----------------------------------------------------------------------

const users = new Map<string, User>();
const sessions = new Map<string, string>();
const orgs = new Map<string, Org>();
const keys = new Map<string, Key>();
const devices = new Map<string, DeviceAuth>([
  ["ABCD-EFGH", { userCode: "ABCD-EFGH", clientLabel: "CLI (dev-laptop)", status: "pending" }],
  ["WXYZ-1234", { userCode: "WXYZ-1234", clientLabel: "CLI (other-box)", status: "pending" }],
]);
const apiLog: Logged[] = [];

const orgsFor = (user: User) => [...user.memberships].map(([id, role]) => {
  const org = orgs.get(id)!;
  return { id, slug: org.slug, role, kind: org.kind, shareFixesToCommunity: org.shareFixesToCommunity };
});
const sessionBody = (user: User, token: string) => ({
  sessionToken: token,
  expiresAt: "2030-01-01T00:00:00.000Z",
  user: { id: user.id, email: user.email, displayName: user.displayName, ...(user.githubLogin ? { githubLogin: user.githubLogin } : {}) },
  activeOrgId: user.activeOrgId,
  organizations: orgsFor(user),
});
const newSession = (user: User): string => {
  const token = randomBytes(24).toString("hex");
  sessions.set(token, user.id);
  SECRET_SESSIONS.push(token);
  return token;
};
const sessionUser = (request: IncomingMessage): User | undefined => {
  const token = request.headers["x-catizen-session"];
  const id = typeof token === "string" ? sessions.get(token) : undefined;
  return id ? users.get(id) : undefined;
};
const publicKey = (key: Key) => ({ id: key.id, label: key.label, tokenPrefix: key.tokenPrefix, scopes: key.scopes, createdAt: key.createdAt, lastUsedAt: key.lastUsedAt, revokedAt: key.revokedAt });
const findByEmail = (email: string): User | undefined => [...users.values()].find((user) => user.email === email);

type Result = { status: number; body: unknown };
const UNAUTHORIZED: Result = { status: 401, body: { code: "UNAUTHORIZED", message: "A valid session is required" } };

function apiRoute(request: IncomingMessage, path: string, search: URLSearchParams, body: Record<string, unknown> | undefined): Result {
  const method = request.method ?? "GET";
  if (method === "GET" && path === "/healthz") return { status: 200, body: { ready: true } };
  if (method === "GET" && path === "/api/v1/auth/providers") return { status: 200, body: { enabled: true, password: true, github: true } };
  if (method === "POST" && path === "/api/v1/auth/register") {
    const email = String(body?.email ?? "");
    const password = String(body?.password ?? "");
    if (password.length < 8) return { status: 400, body: { code: "VALIDATION", message: "password too short" } };
    if (findByEmail(email)) return { status: 409, body: { code: "EMAIL_TAKEN", message: "Email already registered" } };
    const user: User = { id: randomUUID(), email, password, displayName: String(body?.displayName ?? email.split("@")[0]), memberships: new Map(), activeOrgId: null };
    users.set(user.id, user);
    if (body?.orgSlug) {
      const kind = body?.orgKind === "team" ? "team" : "personal";
      const org: Org = { id: randomUUID(), slug: String(body.orgSlug), kind, shareFixesToCommunity: kind === "personal" };
      orgs.set(org.id, org);
      user.memberships.set(org.id, "admin");
      user.activeOrgId = org.id;
    }
    return { status: 201, body: sessionBody(user, newSession(user)) };
  }
  if (method === "POST" && path === "/api/v1/auth/login") {
    const user = findByEmail(String(body?.email ?? ""));
    if (!user || user.password !== body?.password) return { status: 401, body: { code: "INVALID_CREDENTIALS", message: "Invalid email or password" } };
    return { status: 200, body: sessionBody(user, newSession(user)) };
  }
  if (method === "POST" && path === "/api/v1/auth/github/exchange") {
    if (body?.code !== GITHUB_CODE) return { status: 401, body: { code: "GITHUB_CODE_REJECTED", message: "The GitHub code was rejected" } };
    let user = findByEmail("octo@example.test");
    if (!user) {
      user = { id: randomUUID(), email: "octo@example.test", password: "", displayName: "Octo Cat", githubLogin: "octocat", memberships: new Map(), activeOrgId: null };
      users.set(user.id, user);
    }
    return { status: 200, body: sessionBody(user, newSession(user)) };
  }
  if (method === "GET" && path === "/api/v1/auth/me") {
    const user = sessionUser(request);
    if (!user) return UNAUTHORIZED;
    return { status: 200, body: { user: { id: user.id, email: user.email, displayName: user.displayName, ...(user.githubLogin ? { githubLogin: user.githubLogin } : {}) }, activeOrgId: user.activeOrgId, organizations: orgsFor(user), sieProxyEnabled: true } };
  }
  if (method === "POST" && path === "/api/v1/auth/logout") {
    const token = request.headers["x-catizen-session"];
    if (typeof token !== "string" || !sessions.has(token)) return UNAUTHORIZED;
    sessions.delete(token);
    return { status: 200, body: { ok: true } };
  }
  if (method === "POST" && path === "/api/v1/orgs") {
    const user = sessionUser(request);
    if (!user) return UNAUTHORIZED;
    const slug = String(body?.slug ?? "");
    const kind = body?.kind === "personal" ? "personal" : "team";
    if ([...orgs.values()].some((org) => org.slug === slug)) return { status: 409, body: { code: "SLUG_TAKEN", message: "slug taken" } };
    const org: Org = { id: randomUUID(), slug, kind, shareFixesToCommunity: kind === "personal" };
    orgs.set(org.id, org);
    user.memberships.set(org.id, "admin");
    user.activeOrgId ??= org.id;
    return { status: 201, body: { org: { id: org.id, slug, role: "admin", kind, shareFixesToCommunity: org.shareFixesToCommunity }, activeOrgId: user.activeOrgId } };
  }
  if (method === "POST" && path === "/api/v1/auth/org-sharing") {
    const user = sessionUser(request);
    if (!user) return UNAUTHORIZED;
    const orgId = String(body?.orgId ?? "");
    const org = orgs.get(orgId);
    if (!org || !user.memberships.has(orgId)) return { status: 403, body: { code: "FORBIDDEN", message: "not a member" } };
    org.shareFixesToCommunity = Boolean(body?.shareFixesToCommunity);
    return { status: 200, body: { orgId, shareFixesToCommunity: org.shareFixesToCommunity } };
  }
  if (method === "GET" && path === "/api/v1/auth/device") {
    const user = sessionUser(request);
    if (!user) return UNAUTHORIZED;
    const code = String(search.get("code") ?? "");
    const entry = devices.get(code);
    if (!entry) return { status: 404, body: { code: "DEVICE_CODE_INVALID", message: "not found" } };
    return { status: 200, body: { userCode: entry.userCode, clientLabel: entry.clientLabel, status: entry.status, expiresAt: "2030-01-01T00:00:00.000Z" } };
  }
  if (method === "POST" && path === "/api/v1/auth/device/approve") {
    const user = sessionUser(request);
    if (!user) return UNAUTHORIZED;
    const entry = devices.get(String(body?.userCode ?? ""));
    if (!entry || entry.status !== "pending") return { status: 404, body: { code: "DEVICE_CODE_INVALID", message: "invalid" } };
    if (body?.approve === false) {
      entry.status = "denied";
      return { status: 200, body: { status: "denied" } };
    }
    const orgId = String(body?.orgId ?? "");
    const org = orgs.get(orgId);
    if (!org || !user.memberships.has(orgId)) return { status: 403, body: { code: "ORG_FORBIDDEN", message: "not a member" } };
    entry.status = "approved";
    entry.orgId = orgId;
    user.activeOrgId = orgId;
    return { status: 200, body: { status: "approved", org: { id: org.id, slug: org.slug, role: "admin", kind: org.kind, shareFixesToCommunity: org.shareFixesToCommunity } } };
  }
  if (method === "POST" && path === "/api/v1/auth/active-org") {
    const user = sessionUser(request);
    if (!user) return UNAUTHORIZED;
    const orgId = String(body?.orgId ?? "");
    if (!user.memberships.has(orgId)) return { status: 403, body: { code: "FORBIDDEN", message: "not a member" } };
    user.activeOrgId = orgId;
    return { status: 200, body: { activeOrgId: orgId } };
  }
  if (method === "GET" && path === "/api/v1/tokens") {
    const user = sessionUser(request);
    if (!user) return UNAUTHORIZED;
    const orgId = search.get("orgId") ?? "";
    if (!user.memberships.has(orgId)) return { status: 403, body: { code: "FORBIDDEN", message: "not a member" } };
    const items = [...keys.values()].filter((key) => key.orgId === orgId).map(publicKey);
    return { status: 200, body: { orgId, items } };
  }
  if (method === "POST" && path === "/api/v1/tokens") {
    const user = sessionUser(request);
    if (!user) return UNAUTHORIZED;
    const orgId = typeof body?.orgId === "string" ? body.orgId : user.activeOrgId;
    if (!orgId || !user.memberships.has(orgId)) return { status: 409, body: { code: "NO_ACTIVE_ORG", message: "no active org" } };
    const raw = `imn_${randomBytes(16).toString("hex")}`;
    MINTED_KEYS.push(raw);
    const key: Key = { id: randomUUID(), orgId, label: String(body?.label ?? ""), tokenPrefix: raw.slice(0, 12), raw, scopes: ["registry:read"], createdAt: "2030-01-02T03:04:05.000Z", lastUsedAt: null, revokedAt: null };
    keys.set(key.id, key);
    return { status: 201, body: { token: raw, item: publicKey(key) } };
  }
  const revoke = /^\/api\/v1\/tokens\/([^/]+)\/revoke$/.exec(path)?.[1];
  if (method === "POST" && revoke) {
    const user = sessionUser(request);
    if (!user) return UNAUTHORIZED;
    const key = keys.get(decodeURIComponent(revoke));
    if (!key || !user.memberships.has(key.orgId)) return { status: 404, body: { code: "NOT_FOUND", message: "not found" } };
    key.revokedAt ??= "2030-01-03T00:00:00.000Z";
    return { status: 200, body: { id: key.id, revokedAt: key.revokedAt } };
  }
  return { status: 404, body: { code: "NOT_FOUND", message: "not found" } };
}

async function startApi(): Promise<{ base: string; close: () => Promise<void> }> {
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://api.invalid");
      let body: Record<string, unknown> | undefined;
      if (chunks.length) body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      apiLog.push({ method: request.method ?? "GET", path: `${url.pathname}${url.search}`, session: request.headers["x-catizen-session"] as string | undefined, body });
      const result = apiRoute(request, url.pathname, url.searchParams, body);
      response.writeHead(result.status, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(result.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

// --- Marketplace process ---------------------------------------------------------------------------------------------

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

// --- Request helpers -------------------------------------------------------------------------------------------------

type Options = {
  method?: string;
  cookies?: Record<string, string>;
  form?: Record<string, string>;
  headers?: Record<string, string>;
  rawBody?: string;
  revealsKey?: boolean;
};

type Reply = { status: number; body: string; headers: Headers; location: string | null; setCookies: string[] };

async function call(base: string, path: string, options: Options = {}): Promise<Reply> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.cookies) headers.cookie = Object.entries(options.cookies).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("; ");
  let body: string | undefined = options.rawBody;
  if (options.form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(options.form).toString();
  }
  const response = await fetch(new URL(path, base), { method: options.method ?? "GET", headers, body, redirect: "manual" });
  const text = await response.text();
  const setCookies = response.headers.getSetCookie();
  const reply: Reply = { status: response.status, body: text, headers: response.headers, location: response.headers.get("location"), setCookies };
  // Session tokens and passwords must never appear in a body, a location, or any header other than Set-Cookie.
  const surfaces = [text, reply.location ?? "", JSON.stringify([...response.headers].filter(([name]) => name !== "set-cookie"))];
  for (const secret of [...SECRET_SESSIONS, PASSWORD]) {
    for (const surface of surfaces) assert.ok(!surface.includes(secret), `${options.method ?? "GET"} ${path} leaked a session secret or password`);
  }
  if (!options.revealsKey) {
    for (const key of MINTED_KEYS) assert.ok(!text.includes(key), `${options.method ?? "GET"} ${path} repeated a raw API key`);
  }
  return reply;
}

/** Reads one attribute-bearing cookie from Set-Cookie lines. Returns the full line, so attributes can be asserted. */
function setCookieLine(reply: Reply, name: string): string | undefined {
  return reply.setCookies.find((line) => line.startsWith(`${name}=`));
}

function cookieValue(reply: Reply, name: string): string | undefined {
  const line = setCookieLine(reply, name);
  if (!line) return undefined;
  return decodeURIComponent(line.slice(name.length + 1).split(";")[0] ?? "");
}

const csrfOf = (reply: Reply): string => {
  const match = /name="_csrf" value="([^"]+)"/.exec(reply.body);
  assert.ok(match, "page should contain a hidden _csrf field");
  return match[1]!;
};

// --- Shared fixtures ------------------------------------------------------------------------------------------------

let api: { base: string; close: () => Promise<void> };
let main: Marketplace;
let offline: Marketplace;
const running: Marketplace[] = [];

before(async () => {
  api = await startApi();
  main = await startMarketplace({
    CATIZEN_API_URL: api.base,
    GITHUB_CLIENT_ID: "test-client-id",
    CATIZEN_GITHUB_OAUTH_BASE_URL: GITHUB_AUTHORIZE,
  });
  running.push(main);
  offline = await startMarketplace({ CATIZEN_API_URL: `http://127.0.0.1:${await freePort()}` });
  running.push(offline);
});

after(async () => {
  await Promise.all(running.map((marketplace) => marketplace.stop()));
  await api?.close();
});

// The session and CSRF state carried across the ordered scenarios below.
const state: { csrf?: string; csrfCookie?: string; session?: string; orgId?: string; keyId?: string; oauthState?: string; oauthCookie?: string; githubSession?: string } = {};

describe("observability", () => {
  test("healthz answers ok without calling the API", async () => {
    const reply = await call(main.base, "/healthz");
    assert.equal(reply.status, 200);
    assert.match(reply.headers.get("content-type") ?? "", /application\/json/);
    assert.deepEqual(JSON.parse(reply.body), { ok: true });
    assert.equal(reply.headers.get("cache-control"), "no-store");
  });

  test("readyz reports ready only when the API healthz says so", async () => {
    const ready = await call(main.base, "/readyz");
    assert.equal(ready.status, 200);
    assert.deepEqual(JSON.parse(ready.body), { ready: true });
    const down = await call(offline.base, "/readyz");
    assert.equal(down.status, 503);
    assert.deepEqual(JSON.parse(down.body), { ready: false });
  });

  test("metrics are plain text with counters by method, route, and status, and never raw paths", async () => {
    await call(main.base, "/healthz");
    await call(main.base, "/account/does-not-exist-xyz");
    await call(main.base, "/account", { method: "PURGE" });
    const reply = await call(main.base, "/metrics");
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get("content-type"), "text/plain; version=0.0.4; charset=utf-8");
    assert.match(reply.body, /catizen_marketplace_requests_total\{method="GET",route="\/healthz",status="200"\} \d+/);
    assert.match(reply.body, /catizen_marketplace_requests_total\{method="GET",route="other",status="404"\} \d+/);
    assert.match(reply.body, /catizen_marketplace_requests_total\{method="OTHER",route="\/account",status="405"\} \d+/);
    assert.match(reply.body, /catizen_marketplace_uptime_seconds \d/);
    assert.ok(!reply.body.includes("does-not-exist"));
    assert.ok(!reply.body.includes("PURGE"));
  });
});

describe("signup, login, and sessions", () => {
  test("account is unauthenticated until a session cookie exists, and redirects to login", async () => {
    const reply = await call(main.base, "/account");
    assert.equal(reply.status, 303);
    assert.equal(reply.location, "/login");
    assert.equal(reply.headers.get("cache-control"), "no-store");
  });

  test("GET /signup sets a CSRF cookie and renders the form with a hidden _csrf field", async () => {
    const reply = await call(main.base, "/signup");
    assert.equal(reply.status, 200);
    const csrf = setCookieLine(reply, "catizen_csrf");
    assert.ok(csrf, "csrf cookie is set");
    assert.match(csrf, /HttpOnly/);
    assert.match(csrf, /SameSite=Lax/);
    assert.match(csrf, /Path=\//);
    assert.ok(!/;\s*Secure/.test(csrf), "plain http must not mark the CSRF cookie Secure");
    assert.match(reply.body, /action="\/signup"/);
    assert.match(reply.body, /name="password"[^>]*minlength="8"/);
    assert.match(reply.body, /href="\/login"/);
    assert.equal(reply.headers.get("cache-control"), "no-store");
    assert.match(reply.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    state.csrfCookie = cookieValue(reply, "catizen_csrf");
    state.csrf = csrfOf(reply);
    assert.equal(state.csrf, state.csrfCookie);
  });

  test("POST /signup without a CSRF token is refused with 403 and creates nothing", async () => {
    const missing = await call(main.base, "/signup", { method: "POST", form: { email: EMAIL, password: PASSWORD } });
    assert.equal(missing.status, 403);
    const forged = await call(main.base, "/signup", {
      method: "POST", cookies: { catizen_csrf: state.csrfCookie! }, form: { _csrf: "x".repeat(43), email: EMAIL, password: PASSWORD },
    });
    assert.equal(forged.status, 403);
    assert.equal(apiLog.filter((entry) => entry.path === "/api/v1/auth/register").length, 0);
  });

  test("POST /signup with a CSRF token creates a session cookie and redirects to /account", async () => {
    const reply = await call(main.base, "/signup", {
      method: "POST",
      cookies: { catizen_csrf: state.csrfCookie! },
      form: { _csrf: state.csrf!, email: EMAIL, password: PASSWORD, displayName: "Ada Owner", orgSlug: "acme-eng" },
    });
    assert.equal(reply.status, 303);
    assert.equal(reply.location, "/account");
    const session = setCookieLine(reply, "catizen_session");
    assert.ok(session, "session cookie is set");
    assert.match(session, /HttpOnly/);
    assert.match(session, /SameSite=Lax/);
    assert.match(session, /Path=\//);
    assert.match(session, /Max-Age=2592000/);
    assert.ok(!/;\s*Secure/.test(session), "plain http must not mark the session cookie Secure");
    assert.equal(reply.headers.get("cache-control"), "no-store");
    state.session = cookieValue(reply, "catizen_session");
    assert.ok(state.session);
    SECRET_SESSIONS.push(state.session);
    const register = apiLog.find((entry) => entry.path === "/api/v1/auth/register");
    assert.deepEqual(register?.body, { email: EMAIL, password: PASSWORD, displayName: "Ada Owner", orgSlug: "acme-eng", orgKind: "personal" });
  });

  test("a duplicate signup shows an inline message instead of a stack or upstream body", async () => {
    const page = await call(main.base, "/signup", {
      method: "POST", cookies: { catizen_csrf: state.csrfCookie! }, form: { _csrf: state.csrf!, email: EMAIL, password: PASSWORD },
    });
    assert.equal(page.status, 409);
    assert.match(page.body, /Email already registered/);
    assert.ok(!page.body.includes(PASSWORD));
  });

  test("signup validates locally and reports the rule without calling the API", async () => {
    const registerCalls = () => apiLog.filter((entry) => entry.path === "/api/v1/auth/register").length;
    const before = registerCalls();
    const short = await call(main.base, "/signup", {
      method: "POST", cookies: { catizen_csrf: state.csrfCookie! }, form: { _csrf: state.csrf!, email: "new@example.test", password: "short" },
    });
    assert.equal(short.status, 422);
    assert.match(short.body, /at least 8 characters/);
    const badSlug = await call(main.base, "/signup", {
      method: "POST", cookies: { catizen_csrf: state.csrfCookie! }, form: { _csrf: state.csrf!, email: "new@example.test", password: PASSWORD, orgSlug: "Not Valid!" },
    });
    assert.equal(badSlug.status, 422);
    assert.equal(registerCalls(), before, "invalid input must not reach the register endpoint");
  });

  test("login with a wrong password shows the invalid-credentials message and sets no session", async () => {
    const reply = await call(main.base, "/login", {
      method: "POST", cookies: { catizen_csrf: state.csrfCookie! }, form: { _csrf: state.csrf!, email: EMAIL, password: "not-the-password" },
    });
    assert.equal(reply.status, 401);
    assert.match(reply.body, /Invalid email or password/);
    assert.equal(setCookieLine(reply, "catizen_session"), undefined);
  });

  test("login with the right password marks the cookie Secure behind an https proxy and only redirects to safe destinations", async () => {
    const hostile = await call(main.base, "/login", {
      method: "POST", cookies: { catizen_csrf: state.csrfCookie! },
      form: { _csrf: state.csrf!, email: EMAIL, password: PASSWORD, next: "//evil.example.test/steal" },
    });
    assert.equal(hostile.status, 303);
    assert.equal(hostile.location, "/account");
    const reply = await call(main.base, "/login", {
      method: "POST",
      cookies: { catizen_csrf: state.csrfCookie! },
      headers: { "x-forwarded-proto": "https" },
      form: { _csrf: state.csrf!, email: EMAIL, password: PASSWORD },
    });
    assert.equal(reply.status, 303);
    assert.equal(reply.location, "/account");
    const session = setCookieLine(reply, "catizen_session");
    assert.match(session ?? "", /; Secure/);
    assert.equal(reply.headers.get("strict-transport-security"), "max-age=31536000");
    state.session = cookieValue(reply, "catizen_session");
    SECRET_SESSIONS.push(state.session!);
  });

  test("GET /account with a session renders the email, organization, token table, and quickstart", async () => {
    const reply = await call(main.base, "/account", { cookies: { catizen_session: state.session!, catizen_csrf: state.csrfCookie! } });
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get("cache-control"), "no-store");
    assert.ok(reply.body.includes(EMAIL));
    assert.match(reply.body, /Ada Owner/);
    assert.match(reply.body, /acme-eng/);
    assert.match(reply.body, /Active org/);
    assert.match(reply.body, /Personal/);
    assert.match(reply.body, /Sharing ON/);
    assert.match(reply.body, /No connected devices or API keys yet/);
    assert.match(reply.body, /MCP quickstart/);
    assert.ok(reply.body.includes("npm install -g catizen"));
    assert.ok(reply.body.includes("catizen auth login"));
    assert.ok(reply.body.includes("catizen init --mcp --hooks"));
    assert.ok(reply.body.includes("catizen doctor --mcp"));
    assert.match(reply.body, /Hosted SIE proxy active/);
    assert.match(reply.body, /action="\/logout"/);
    assert.ok(!reply.body.includes("Copy this key now"));
    const me = apiLog.filter((entry) => entry.path === "/api/v1/auth/me").at(-1);
    assert.equal(me?.session, state.session, "the session travels in the header, not the URL");
    assert.ok(!apiLog.some((entry) => entry.path.includes(state.session!)), "session never appears in a URL");
  });

  test("the account page is never cached and its nav entry is reachable", async () => {
    const reply = await call(main.base, "/account", { cookies: { catizen_session: state.session! } });
    assert.equal(reply.headers.get("cache-control"), "no-store");
    assert.match(reply.body, /href="\/account"[^>]*>Account</);
  });
});

describe("organizations and API keys", () => {
  const withSession = () => ({ catizen_session: state.session!, catizen_csrf: state.csrfCookie! });

  test("organization creation validates the slug, then creates and reports success via flash", async () => {
    const bad = await call(main.base, "/account/orgs", { method: "POST", cookies: withSession(), form: { _csrf: state.csrf!, slug: "Bad Slug!" } });
    assert.equal(bad.status, 422);
    assert.match(bad.body, /lowercase letters, digits, or dashes/);
    const reply = await call(main.base, "/account/orgs", { method: "POST", cookies: withSession(), form: { _csrf: state.csrf!, slug: "widgets-lab", kind: "team" } });
    assert.equal(reply.status, 303);
    assert.equal(reply.location, "/account?flash=org-created");
    const page = await call(main.base, "/account?flash=org-created", { cookies: withSession() });
    assert.match(page.body, /Organization created/);
    assert.match(page.body, /widgets-lab/);
    assert.match(page.body, /Team/);
    assert.match(page.body, />Private</);
    assert.match(page.body, /Turn sharing on/);
    assert.match(page.body, /aria-label="Switch to widgets-lab"/);
  });

  test("switching the active organization validates the id and then changes it", async () => {
    const bad = await call(main.base, "/account/active-org", { method: "POST", cookies: withSession(), form: { _csrf: state.csrf!, orgId: "not-a-uuid" } });
    assert.equal(bad.status, 422);
    const page = await call(main.base, "/account", { cookies: withSession() });
    const switchForm = /action="\/account\/active-org"[\s\S]*?name="orgId" value="([^"]+)"/.exec(page.body);
    assert.ok(switchForm, "a switch form exists for the non-active org");
    state.orgId = switchForm[1];
    const reply = await call(main.base, "/account/active-org", { method: "POST", cookies: withSession(), form: { _csrf: state.csrf!, orgId: state.orgId! } });
    assert.equal(reply.status, 303);
    assert.equal(reply.location, "/account?flash=org-switched");
    const after = await call(main.base, "/account", { cookies: withSession() });
    assert.match(after.body, /Active org · widgets-lab/);
    const switched = apiLog.filter((entry) => entry.path === "/api/v1/auth/active-org").at(-1);
    assert.deepEqual(switched?.body, { orgId: state.orgId });
  });

  test("toggling community sharing requires CSRF and updates organization sharing setting", async () => {
    const forged = await call(main.base, "/account/org-sharing", { method: "POST", cookies: withSession(), form: { orgId: state.orgId!, share: "1" } });
    assert.equal(forged.status, 403);
    const reply = await call(main.base, "/account/org-sharing", { method: "POST", cookies: withSession(), form: { _csrf: state.csrf!, orgId: state.orgId!, share: "1" } });
    assert.equal(reply.status, 303);
    assert.equal(reply.location, "/account?flash=sharing-updated");
    const toggleCall = apiLog.filter((entry) => entry.path === "/api/v1/auth/org-sharing").at(-1);
    assert.deepEqual(toggleCall?.body, { orgId: state.orgId, shareFixesToCommunity: true });
    // Toggle back off for the team org
    const off = await call(main.base, "/account/org-sharing", { method: "POST", cookies: withSession(), form: { _csrf: state.csrf!, orgId: state.orgId!, share: "0" } });
    assert.equal(off.status, 303);
  });

  test("device browser login redirects unauthenticated visitors, then approves and denies codes with org selection", async () => {
    const anon = await call(main.base, "/auth/device?code=ABCD-EFGH");
    assert.equal(anon.status, 303);
    assert.equal(anon.location, "/login?next=%2Fauth%2Fdevice%3Fcode%3DABCD-EFGH");

    const prompt = await call(main.base, "/auth/device?code=ABCD-EFGH", { cookies: withSession() });
    assert.equal(prompt.status, 200);
    assert.equal(prompt.headers.get("cache-control"), "no-store");
    assert.match(prompt.body, /ABCD-EFGH/);
    assert.match(prompt.body, /CLI \(dev-laptop\)/);
    assert.match(prompt.body, /acme-eng/);
    assert.match(prompt.body, /widgets-lab/);

    const approved = await call(main.base, "/auth/device", {
      method: "POST",
      cookies: withSession(),
      form: { _csrf: state.csrf!, userCode: "ABCD-EFGH", orgId: state.orgId!, decision: "approve" },
    });
    assert.equal(approved.status, 200);
    assert.match(approved.body, /CLI AUTHORIZED/);
    assert.match(approved.body, /widgets-lab/);
    assert.match(approved.body, /Community sharing is OFF/);

    const denied = await call(main.base, "/auth/device", {
      method: "POST",
      cookies: withSession(),
      form: { _csrf: state.csrf!, userCode: "WXYZ-1234", decision: "deny" },
    });
    assert.equal(denied.status, 200);
    assert.match(denied.body, /Sign-in cancelled/);
  });

  test("minting without a CSRF token is refused", async () => {
    const reply = await call(main.base, "/account/tokens", { method: "POST", cookies: withSession(), form: { label: "sneaky" } });
    assert.equal(reply.status, 403);
    assert.equal(MINTED_KEYS.length, 0);
  });

  test("minting shows the raw key once, with the quickstart pre-filled, and never in a URL", async () => {
    const reply = await call(main.base, "/account/tokens", {
      method: "POST", cookies: withSession(), form: { _csrf: state.csrf!, label: "laptop-claude-code" }, revealsKey: true,
    });
    assert.equal(reply.status, 200);
    assert.equal(reply.location, null);
    assert.equal(reply.headers.get("cache-control"), "no-store");
    assert.equal(MINTED_KEYS.length, 1);
    const raw = MINTED_KEYS[0]!;
    assert.ok(reply.body.includes("Copy this key now"));
    assert.ok(reply.body.includes(raw), "the raw key is shown in the reveal block");
    assert.ok(reply.body.includes(`export CATIZEN_API_URL="${api.base}"`));
    assert.ok(reply.body.includes(`export CATIZEN_API_TOKEN="${raw}"`));
    assert.match(reply.body, /catizen init --mcp --hooks/);
    assert.ok(!reply.setCookies.some((line) => line.includes(raw)));
    const minted = apiLog.filter((entry) => entry.path === "/api/v1/tokens" && entry.method === "POST").at(-1);
    assert.deepEqual(minted?.body, { label: "laptop-claude-code" });
    assert.equal(minted?.session, state.session);
  });

  test("the raw key is gone on the next visit, and the list shows only its prefix and status", async () => {
    const reply = await call(main.base, "/account", { cookies: withSession() });
    assert.equal(reply.status, 200);
    assert.ok(!reply.body.includes("Copy this key now"));
    assert.ok(!reply.body.includes(MINTED_KEYS[0]!));
    assert.ok(reply.body.includes(MINTED_KEYS[0]!.slice(0, 12)));
    assert.match(reply.body, /laptop-claude-code/);
    assert.match(reply.body, /status verified">active</);
    const revoke = /name="tokenId" value="([^"]+)"/.exec(reply.body);
    assert.ok(revoke, "active keys carry a revoke form");
    state.keyId = revoke[1];
  });

  test("revoking requires a CSRF token, then revokes and reports via flash", async () => {
    const forged = await call(main.base, "/account/tokens/revoke", { method: "POST", cookies: withSession(), form: { tokenId: state.keyId! } });
    assert.equal(forged.status, 403);
    const reply = await call(main.base, "/account/tokens/revoke", { method: "POST", cookies: withSession(), form: { _csrf: state.csrf!, tokenId: state.keyId! } });
    assert.equal(reply.status, 303);
    assert.equal(reply.location, "/account?flash=token-revoked");
    const page = await call(main.base, "/account?flash=token-revoked", { cookies: withSession() });
    assert.match(page.body, /Session\/API key revoked/);
    assert.match(page.body, /status danger">revoked</);
    assert.ok(!page.body.includes(`name="tokenId" value="${state.keyId}"`), "revoked keys carry no revoke form");
  });
});

describe("GitHub sign-in", () => {
  test("start redirects to GitHub authorize with a state cookie and no secret", async () => {
    const reply = await call(main.base, "/auth/github/start");
    assert.equal(reply.status, 303);
    const location = new URL(reply.location!);
    assert.equal(`${location.origin}${location.pathname}`, `${GITHUB_AUTHORIZE}/login/oauth/authorize`);
    assert.equal(location.searchParams.get("client_id"), "test-client-id");
    assert.equal(location.searchParams.get("redirect_uri"), `${main.base}/auth/github/callback`);
    assert.equal(location.searchParams.get("scope"), "read:user user:email");
    const oauthState = location.searchParams.get("state");
    assert.ok(oauthState && oauthState.length >= 32);
    assert.match(oauthState, /^[A-Za-z0-9_-]+$/, "state is URL safe without encoding");
    const cookie = setCookieLine(reply, "catizen_oauth_state");
    assert.ok(cookie, "state cookie is set");
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Max-Age=600/);
    assert.equal(cookieValue(reply, "catizen_oauth_state"), oauthState);
    state.oauthState = oauthState;
    state.oauthCookie = oauthState;
  });

  test("callback with a mismatched state is refused and clears the state cookie", async () => {
    const reply = await call(main.base, `/auth/github/callback?code=${GITHUB_CODE}&state=wrong-state`, {
      cookies: { catizen_oauth_state: state.oauthCookie! },
    });
    assert.equal(reply.status, 400);
    assert.equal(setCookieLine(reply, "catizen_session"), undefined);
    assert.match(setCookieLine(reply, "catizen_oauth_state") ?? "", /Max-Age=0/);
  });

  test("callback with a matching state exchanges the code, sets the session, and clears the state cookie", async () => {
    const reply = await call(main.base, `/auth/github/callback?code=${GITHUB_CODE}&state=${state.oauthState}`, {
      cookies: { catizen_oauth_state: state.oauthCookie!, catizen_csrf: state.csrfCookie! },
    });
    assert.equal(reply.status, 303);
    assert.equal(reply.location, "/account");
    state.githubSession = cookieValue(reply, "catizen_session");
    assert.ok(state.githubSession);
    SECRET_SESSIONS.push(state.githubSession);
    assert.match(setCookieLine(reply, "catizen_oauth_state") ?? "", /Max-Age=0/);
    const exchange = apiLog.filter((entry) => entry.path === "/api/v1/auth/github/exchange").at(-1);
    assert.deepEqual(exchange?.body, { code: GITHUB_CODE, redirectUri: `${main.base}/auth/github/callback` });
    const page = await call(main.base, "/account", { cookies: { catizen_session: state.githubSession! } });
    assert.match(page.body, /GitHub/);
    assert.match(page.body, /octocat/);
  });

  test("callback with a rejected code shows the sign-in error on the login page", async () => {
    const reply = await call(main.base, `/auth/github/callback?code=bad-code&state=${state.oauthState}`, {
      cookies: { catizen_oauth_state: state.oauthCookie! },
    });
    assert.equal(reply.status, 401);
    assert.match(reply.body, /GitHub sign-in could not be completed/);
  });
});

describe("sign-out and request rules", () => {
  test("logout needs CSRF, clears the session cookie, and redirects to the home page", async () => {
    const forged = await call(main.base, "/logout", { method: "POST", cookies: { catizen_session: state.session!, catizen_csrf: state.csrfCookie! }, form: {} });
    assert.equal(forged.status, 403);
    const reply = await call(main.base, "/logout", {
      method: "POST", cookies: { catizen_session: state.session!, catizen_csrf: state.csrfCookie! }, form: { _csrf: state.csrf! },
    });
    assert.equal(reply.status, 303);
    assert.equal(reply.location, "/");
    assert.match(setCookieLine(reply, "catizen_session") ?? "", /Max-Age=0/);
    assert.ok(apiLog.some((entry) => entry.path === "/api/v1/auth/logout" && entry.session === state.session));
    const after = await call(main.base, "/account", { cookies: { catizen_session: state.session! } });
    assert.equal(after.status, 303);
    assert.equal(after.location, "/login");
  });

  test("an expired session on /account clears its cookie and redirects to login", async () => {
    const reply = await call(main.base, "/account", { cookies: { catizen_session: "expired-session-value-00000000" } });
    assert.equal(reply.status, 303);
    assert.equal(reply.location, "/login");
    assert.match(setCookieLine(reply, "catizen_session") ?? "", /Max-Age=0/);
  });

  test("oversized forms answer 413 before any API call", async () => {
    const before = apiLog.length;
    const reply = await call(main.base, "/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      rawBody: `_csrf=${"a".repeat(70 * 1024)}`,
    });
    assert.equal(reply.status, 413);
    assert.equal(apiLog.length, before);
  });

  test("POST to GET-only pages still answers 405 with Allow: GET, and account routes list their methods", async () => {
    const root = await call(main.base, "/", { method: "POST" });
    assert.equal(root.status, 405);
    assert.equal(root.headers.get("allow"), "GET");
    const publish = await call(main.base, "/publish", { method: "POST" });
    assert.equal(publish.headers.get("allow"), "GET");
    const account = await call(main.base, "/account", { method: "POST" });
    assert.equal(account.status, 405);
    assert.equal(account.headers.get("allow"), "GET");
    const logout = await call(main.base, "/logout");
    assert.equal(logout.status, 405);
    assert.equal(logout.headers.get("allow"), "POST");
    const login = await call(main.base, "/login");
    assert.equal(login.status, 200);
  });

  test("unknown routes remain 404 and the marketplace printed no session secret or password", async () => {
    assert.equal((await call(main.base, "/no-such-page")).status, 404);
    for (const secret of [...SECRET_SESSIONS, PASSWORD, ...MINTED_KEYS]) {
      assert.ok(!main.output().includes(secret), "marketplace output must not contain secrets");
    }
  });
});
