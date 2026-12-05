import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const marketplaceEntry = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const session = "imns_community_session_token_0123456789";
const orgId = "00000000-0000-4000-8000-000000000111";
const fix = (title: string) => ({ title, symptom: "<img src=x onerror=alert(1)>", context: "Node runtime", rootCause: "A stale callback", resolution: "Guard the update", verification: { check: "node --test", outcome: "passed" } });
const listing = {
  total: 2, filtered: 2, stacks: ["Node.js", "TypeScript"], difficulties: ["common-ai-trap", "niche"], licenses: ["MIT", "Apache-2.0"],
  items: [
    { eventId: "00000000-0000-4000-8000-000000000001", id: "sha256:a", createdAt: "2026-01-01T00:00:00.000Z", stack: "Node.js", difficulty: "common-ai-trap", repo: "owner/repo", license: "MIT", prNumber: 42, sourceUrl: "https://github.com/owner/repo/pull/42", tags: ["async", "<script>tag</script>"], fix: fix("<script>alert(1)</script> Bug") },
    { eventId: "00000000-0000-4000-8000-000000000002", id: "sha256:b", createdAt: "2026-01-01T00:00:00.000Z", stack: "TypeScript", difficulty: "niche", repo: "owner/unsafe", license: "Apache-2.0", prNumber: 43, sourceUrl: "javascript:alert(2)", tags: [], fix: fix("Unsafe source URL") },
  ],
};
const apiCalls: { method: string; path: string; session?: string }[] = [];

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startApi(): Promise<{ base: string; close: () => Promise<void> }> {
  const server: Server = createServer(async (request: IncomingMessage, response) => {
    const url = new URL(request.url ?? "/", "http://fixture.invalid");
    apiCalls.push({ method: request.method ?? "GET", path: `${url.pathname}${url.search}`, session: request.headers["x-catizen-session"] as string | undefined });
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    const send = (status: number, value: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (url.pathname === "/api/v1/community/fixes") return send(200, listing);
    if (url.pathname === "/api/v1/auth/providers") return send(200, { enabled: true, password: true, github: false });
    if (url.pathname === "/api/v1/auth/register" && request.method === "POST") return send(201, { sessionToken: session });
    if (url.pathname === "/api/v1/auth/me" && request.headers["x-catizen-session"] === session) return send(200, { user: { id: "user-1", email: "community@example.test", displayName: "Community User" }, activeOrgId: orgId, organizations: [{ id: orgId, slug: "community-workspace", role: "admin" }], sieProxyEnabled: false });
    if (url.pathname === "/api/v1/tokens" && request.headers["x-catizen-session"] === session) return send(200, { items: [] });
    if (url.pathname === "/api/v1/community/import" && request.method === "POST" && request.headers["x-catizen-session"] === session) return send(200, { seeded: 2, skipped: 0, total: 2 });
    return send(404, { code: "NOT_FOUND" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}

async function startMarketplace(apiUrl: string): Promise<{ base: string; child: ChildProcess; stop: () => Promise<void> }> {
  const port = await freePort();
  const child = spawn(process.execPath, [marketplaceEntry], { env: { ...process.env, CATIZEN_API_URL: apiUrl, CATIZEN_MARKETPLACE_HOST: "127.0.0.1", CATIZEN_MARKETPLACE_PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", (chunk) => output += chunk.toString());
  child.stderr?.on("data", (chunk) => output += chunk.toString());
  const started = Date.now();
  while (!output.includes("listening on")) {
    if (child.exitCode !== null || Date.now() - started > 10_000) { child.kill(); throw new Error(`marketplace did not start: ${output}`); }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return { base: `http://127.0.0.1:${port}`, child, stop: () => new Promise((resolve) => { if (child.exitCode !== null) return resolve(); child.once("exit", () => resolve()); child.kill(); }) };
}

async function call(base: string, path: string, options: { method?: string; cookies?: Record<string, string>; form?: Record<string, string> } = {}) {
  const headers: Record<string, string> = {};
  if (options.cookies) headers.cookie = Object.entries(options.cookies).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("; ");
  const body = options.form ? new URLSearchParams(options.form).toString() : undefined;
  if (body) headers["content-type"] = "application/x-www-form-urlencoded";
  const response = await fetch(new URL(path, base), { method: options.method ?? "GET", headers, body, redirect: "manual" });
  return { status: response.status, body: await response.text(), headers: response.headers, location: response.headers.get("location"), cookies: response.headers.getSetCookie() };
}

let api: Awaited<ReturnType<typeof startApi>>;
let marketplace: Awaited<ReturnType<typeof startMarketplace>>;
before(async () => { api = await startApi(); marketplace = await startMarketplace(api.base); });
after(async () => { await marketplace?.stop(); await api?.close(); });

test("GET /fixes forwards filters, escapes fix content, and only links safe HTTP URLs", async () => {
  const response = await call(marketplace.base, "/fixes?q=stale%20callback&stack=Node.js&difficulty=common-ai-trap&license=MIT");
  assert.equal(response.status, 200);
  assert.match(response.body, /Community fix library/);
  assert.match(response.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt; Bug/);
  assert.match(response.body, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(response.body, /href="https:\/\/github.com\/owner\/repo\/pull\/42"/);
  assert.doesNotMatch(response.body, /href="javascript:/);
  assert.match(response.body, /AI trap/);
  assert.ok(apiCalls.some((call) => call.path === "/api/v1/community/fixes?q=stale+callback&stack=Node.js&difficulty=common-ai-trap&license=MIT"));
});

test("community import requires CSRF and forwards the authenticated session", async () => {
  const rejected = await call(marketplace.base, "/account/import-community", { method: "POST", form: { _csrf: "forged" } });
  assert.equal(rejected.status, 403);
  assert.equal(apiCalls.filter((call) => call.path === "/api/v1/community/import").length, 0);

  const signup = await call(marketplace.base, "/signup");
  const csrfCookie = signup.cookies.find((cookie) => cookie.startsWith("catizen_csrf="))?.split(";")[0]?.split("=")[1];
  const csrf = /name="_csrf" value="([^"]+)"/.exec(signup.body)?.[1];
  assert.ok(csrfCookie && csrf);
  const created = await call(marketplace.base, "/signup", { method: "POST", cookies: { catizen_csrf: csrfCookie }, form: { _csrf: csrf, email: "community@example.test", password: "long-enough-password" } });
  const sessionCookie = created.cookies.find((cookie) => cookie.startsWith("catizen_session="))?.split(";")[0]?.split("=")[1];
  assert.ok(sessionCookie);
  const account = await call(marketplace.base, "/account", { cookies: { catizen_session: sessionCookie!, catizen_csrf: csrfCookie } });
  assert.match(account.body, /Browse fix library/);
  assert.match(account.body, /Import community fixes/);
  const csrfForm = /name="_csrf" value="([^"]+)"/.exec(account.body)?.[1];
  assert.ok(csrfForm);
  assert.equal(csrfForm, csrfCookie);
  const imported = await call(marketplace.base, "/account/import-community", { method: "POST", cookies: { catizen_session: sessionCookie!, catizen_csrf: csrfCookie }, form: { _csrf: csrfForm! } });
  assert.equal(imported.status, 303);
  assert.equal(imported.location, "/account?flash=community-imported");
  assert.ok(apiCalls.some((call) => call.path === "/api/v1/community/import" && call.session === decodeURIComponent(sessionCookie!)));
});

test("GET /fixes paginates lists above 50 items and preserves filters", async () => {
  const originalItems = listing.items;
  const originalTotal = listing.total;
  const originalFiltered = listing.filtered;
  try {
    listing.items = Array.from({ length: 65 }, (_, index) => ({
      eventId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      id: `sha256:${String(index + 1).padStart(64, "0")}`,
      createdAt: "2026-01-01T00:00:00.000Z",
      stack: "Node.js",
      difficulty: "common-ai-trap",
      repo: `owner/repo-${index + 1}`,
      license: "MIT",
      prNumber: index + 1,
      sourceUrl: `https://github.com/owner/repo-${index + 1}/pull/${index + 1}`,
      tags: ["async"],
      fix: fix(`Paginated Fix ${index + 1}`),
    }));
    listing.total = 65;
    listing.filtered = 65;

    const page1 = await call(marketplace.base, "/fixes?stack=Node.js");
    assert.equal(page1.status, 200);
    assert.match(page1.body, /65 fixes · Showing 1–50 \(Page 1 of 2\)/);
    assert.match(page1.body, /Paginated Fix 1</);
    assert.match(page1.body, /Paginated Fix 50</);
    assert.doesNotMatch(page1.body, /Paginated Fix 51</);
    assert.match(page1.body, /href="\/fixes\?stack=Node\.js&amp;page=2"/);

    const page2 = await call(marketplace.base, "/fixes?stack=Node.js&page=2");
    assert.equal(page2.status, 200);
    assert.match(page2.body, /65 fixes · Showing 51–65 \(Page 2 of 2\)/);
    assert.match(page2.body, /Paginated Fix 51</);
    assert.match(page2.body, /Paginated Fix 65</);
    assert.doesNotMatch(page2.body, /Paginated Fix 50</);
    assert.match(page2.body, /href="\/fixes\?stack=Node\.js"/);
  } finally {
    listing.items = originalItems;
    listing.total = originalTotal;
    listing.filtered = originalFiltered;
  }
});


test("landing page shows live library counts from the community API", async () => {
  const response = await call(marketplace.base, "/");
  assert.equal(response.status, 200);
  assert.match(response.body, /Browse 2 community fixes/);
  assert.match(response.body, /<strong>2<\/strong><span>verified fixes<\/span>/);
  assert.match(response.body, /<strong>2<\/strong><span>open-source repositories<\/span>/);
  assert.doesNotMatch(response.body, /\b270\b/);
});

test("signed-in visitors see their account in the nav on every public page", async () => {
  for (const path of ["/", "/fixes", "/explore", "/publish"]) {
    const signedIn = await call(marketplace.base, path, { cookies: { catizen_session: session } });
    assert.match(signedIn.body, /class="nav-user" href="\/account"/, `${path} shows the user chip`);
    assert.match(signedIn.body, /Community User/);
    assert.match(signedIn.body, /community-workspace/);
    assert.doesNotMatch(signedIn.body, /<div class="nav-actions"><a href="\/login">Sign in<\/a>/);
    assert.doesNotMatch(signedIn.body, /href="\/signup/, `${path} has no sign-up CTA for a signed-in user`);
  }
  const anonHome = await call(marketplace.base, "/");
  assert.match(anonHome.body, /href="\/signup"/);
  const anonymous = await call(marketplace.base, "/fixes");
  assert.match(anonymous.body, /<div class="nav-actions"><a href="\/login">Sign in<\/a>/);
  assert.doesNotMatch(anonymous.body, /class="nav-user"/);
  const bogus = await call(marketplace.base, "/fixes", { cookies: { catizen_session: "imns_not_a_real_session_token" } });
  assert.doesNotMatch(bogus.body, /class="nav-user"/);
});
