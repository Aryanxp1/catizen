import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { layout, notice, viewerContext, type Page, type Viewer } from "./html.ts";
import { explore, vaccineDetail } from "./pages/vaccines.ts";
import { jobPage, jobsPage, patchLookupPage, patchPage, repositoriesPage, repositoryPage, runPage } from "./pages/organization.ts";
import { publishPage } from "./pages/publish.ts";
import { fixesPage } from "./pages/fixes.ts";
import { homePage } from "./pages/home.ts";
import { accountPage, apiMessage, devicePage, loginPage, signupPage, type ApiKey, type Me, type OrgKind, type Organization } from "./pages/account.ts";
import { apiRequest, isUuid, publicApiUrl, RegistryError, type ApiResponse } from "./registry-client.ts";

const port = Number(process.env.CATIZEN_MARKETPLACE_PORT ?? process.env.PORT ?? 4200);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("Invalid marketplace port");
const host = process.env.CATIZEN_MARKETPLACE_HOST ?? "127.0.0.1";
const startedAt = Date.now();

const SESSION_COOKIE = "catizen_session";
const CSRF_COOKIE = "catizen_csrf";
const OAUTH_STATE_COOKIE = "catizen_oauth_state";
const OAUTH_NEXT_COOKIE = "catizen_oauth_next";
const SESSION_MAX_AGE = 2592000;
const OAUTH_STATE_MAX_AGE = 600;
const MAX_FORM_BYTES = 64 * 1024;
const SESSION_SHAPE = /^[\x21-\x7e]{8,512}$/;
const CSRF_SHAPE = /^[A-Za-z0-9_-]{32,128}$/;
const ORG_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const API_KEY_SHAPE = /^imn_[\x21-\x7e]{8,256}$/;
const GITHUB_CODE = /^[\w.-]{1,256}$/;
const TOKEN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const securityHeaders = {
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
};

// Decodes one path segment. A malformed escape yields null so the page can answer with a 400 instead of throwing.
function segment(pathname: string, prefix: string): string | null {
  try {
    return decodeURIComponent(pathname.slice(prefix.length));
  } catch {
    return null;
  }
}

const notFoundPage = (): Page => ({
  status: 404,
  html: layout("Not found", `<section class="notice"><p class="eyebrow">404</p><h1>Page not found</h1><p>The requested marketplace page does not exist.</p><a class="button" href="/explore">Explore vaccines</a></section>`),
});

// Organization pages hold registry data behind a server-side token, and account pages hold session state.
// Both must not be stored by caches.
const organizationPath = /^\/(repositories|jobs|runs|patches)(\/|$)/;
const accountPath = /^\/(login|signup|logout|account(\/|$)|auth\/(github\/|device$))/;
const cacheFor = (pathname: string): string => organizationPath.test(pathname) || accountPath.test(pathname) ? "no-store" : "no-cache";

// Routes that accept POST, and the routes that also accept GET. Any other non-GET request answers 405 with Allow: GET.
const postPaths = new Set(["/login", "/signup", "/logout", "/auth/device", "/account/orgs", "/account/active-org", "/account/org-sharing", "/account/tokens", "/account/tokens/revoke", "/account/import-community"]);
const getAndPostPaths = new Set(["/login", "/signup", "/auth/device"]);
const allowFor = (pathname: string): string => postPaths.has(pathname) ? (getAndPostPaths.has(pathname) ? "GET, POST" : "POST") : "GET";

// --- Cookies, CSRF, and form parsing -------------------------------------------------------------------------------

/** Parses a Cookie header without trusting it. Malformed pairs are skipped and the first occurrence of a name wins. */
function parseCookies(header: string | undefined): Record<string, string> {
  const jar: Record<string, string> = Object.create(null);
  if (!header || header.length > 8192) return jar;
  for (const part of header.split(";")) {
    const equals = part.indexOf("=");
    if (equals < 1) continue;
    const name = part.slice(0, equals).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(name) || name in jar) continue;
    try {
      jar[name] = decodeURIComponent(part.slice(equals + 1).trim());
    } catch {
      continue;
    }
  }
  return jar;
}

const isSecure = (request: IncomingMessage): boolean => {
  const forwarded = String(request.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim();
  return (process.env.CATIZEN_PUBLIC_URL ?? "").startsWith("https://") || forwarded === "https";
};

const responseSecurityHeaders = (request: IncomingMessage) => ({
  ...securityHeaders,
  ...(isSecure(request) ? { "strict-transport-security": "max-age=31536000" } : {}),
});

function setCookie(name: string, value: string, request: IncomingMessage, attributes: { maxAge?: number; path?: string } = {}): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${attributes.path ?? "/"}`, "HttpOnly", "SameSite=Lax"];
  if (attributes.maxAge !== undefined) parts.push(`Max-Age=${attributes.maxAge}`);
  if (isSecure(request)) parts.push("Secure");
  return parts.join("; ");
}

const sessionCookie = (token: string, request: IncomingMessage): string => setCookie(SESSION_COOKIE, token, request, { maxAge: SESSION_MAX_AGE });
const clearSessionCookie = (request: IncomingMessage): string => setCookie(SESSION_COOKIE, "", request, { maxAge: 0 });
const clearOAuthCookie = (request: IncomingMessage): string => setCookie(OAUTH_STATE_COOKIE, "", request, { maxAge: 0, path: "/auth/github" });
const clearOAuthNextCookie = (request: IncomingMessage): string => setCookie(OAUTH_NEXT_COOKIE, "", request, { maxAge: 0, path: "/auth/github" });

/** Returns a usable session token from the cookie jar, or undefined when the cookie is absent or malformed. */
function sessionFrom(cookies: Record<string, string>): string | undefined {
  const value = cookies[SESSION_COOKIE];
  return value && SESSION_SHAPE.test(value) ? value : undefined;
}

function safeEqual(expected: string, submitted: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(submitted);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Reuses the CSRF cookie when it is well formed. Otherwise issues a fresh one, which the caller must set on the response. */
function ensureCsrf(request: IncomingMessage, cookies: Record<string, string>): { token: string; cookies: string[] } {
  const existing = cookies[CSRF_COOKIE];
  if (existing && CSRF_SHAPE.test(existing)) return { token: existing, cookies: [] };
  const token = randomBytes(32).toString("base64url");
  return { token, cookies: [setCookie(CSRF_COOKIE, token, request)] };
}

function csrfMatches(cookies: Record<string, string>, submitted: string | null): boolean {
  const expected = cookies[CSRF_COOKIE];
  return Boolean(expected && CSRF_SHAPE.test(expected) && submitted && safeEqual(expected, submitted));
}

/** Reads an urlencoded body with a hard size cap. Anything larger than the cap returns "too-large" before parsing. */
async function readForm(request: IncomingMessage): Promise<URLSearchParams | "too-large"> {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > MAX_FORM_BYTES) return "too-large";
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_FORM_BYTES) return "too-large";
    chunks.push(buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/** Only same-site relative paths may be used as a post-login destination. */
function safeNext(value: string | null | undefined): string | undefined {
  if (!value || value.length > 256) return undefined;
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\") || /[\r\n\0]/.test(value)) return undefined;
  return value;
}

// --- Registry-backed helpers ---------------------------------------------------------------------------------------

/** Calls the API. Returns null only when the API is unreachable, so callers can show one unavailable message. */
async function callApi<T>(method: "GET" | "POST" | "DELETE", path: string, options: { sessionToken?: string; body?: unknown } = {}): Promise<ApiResponse<T> | null> {
  try {
    return await apiRequest<T>(method, path, options);
  } catch (error) {
    if (error instanceof RegistryError) return null;
    throw error;
  }
}

const sessionTokenFrom = (data: unknown): string | undefined => {
  const token = (data as { sessionToken?: unknown } | null)?.sessionToken;
  return typeof token === "string" && SESSION_SHAPE.test(token) ? token : undefined;
};

const errorCode = (data: unknown): string | undefined => {
  const code = (data as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
};

const failureStatus = (status: number): number => status >= 500 || status < 200 ? 503 : 422;

const isMe = (value: unknown): value is Me => Boolean(value) && typeof value === "object"
  && typeof (value as Me).user === "object" && (value as Me).user !== null && Array.isArray((value as Me).organizations);

function callbackUrl(): string {
  return `${(process.env.CATIZEN_PUBLIC_URL || `http://${host}:${port}`).replace(/\/$/, "")}/auth/github/callback`;
}

/** Which sign-in methods the API offers. An unreachable API disables both, with an explanation. */
async function providerState(): Promise<{ auth: boolean; github: boolean; error?: string }> {
  const reply = await callApi<{ enabled?: boolean; password?: boolean; github?: boolean }>("GET", "/api/v1/auth/providers");
  if (!reply || !reply.ok) return { auth: false, github: false, error: "The API did not answer, so sign-in is unavailable right now." };
  const data = reply.data as { enabled?: boolean; password?: boolean; github?: boolean };
  return { auth: data.enabled === true && data.password === true, github: data.github === true };
}

// --- Account views ---------------------------------------------------------------------------------------------------

type Loaded = { kind: "ok"; me: Me; tokens: ApiKey[]; tokensFailed: boolean } | { kind: "expired" } | { kind: "unavailable" };

async function loadAccount(session: string): Promise<Loaded> {
  const me = await callApi<Me>("GET", "/api/v1/auth/me", { sessionToken: session });
  if (!me) return { kind: "unavailable" };
  if (me.status === 401) return { kind: "expired" };
  if (!me.ok || !isMe(me.data)) return { kind: "unavailable" };
  if (!me.data.activeOrgId) return { kind: "ok", me: me.data, tokens: [], tokensFailed: false };
  const tokens = await callApi<{ items?: ApiKey[] }>("GET", `/api/v1/tokens?orgId=${encodeURIComponent(me.data.activeOrgId)}`, { sessionToken: session });
  if (!tokens) return { kind: "ok", me: me.data, tokens: [], tokensFailed: true };
  if (tokens.status === 401) return { kind: "expired" };
  if (!tokens.ok) return { kind: "ok", me: me.data, tokens: [], tokensFailed: true };
  const items = (tokens.data as { items?: ApiKey[] }).items;
  return { kind: "ok", me: me.data, tokens: Array.isArray(items) ? items : [], tokensFailed: false };
}

const flashMessages: Record<string, string> = {
  "org-created": "Organization created. It is now available in your workspace list.",
  "org-switched": "Active organization changed.",
  "sharing-updated": "Community sharing preference updated.",
  "token-revoked": "Session/API key revoked. It stops working immediately.",
  "community-imported": "Open-source community fixes imported into your active workspace.",
};

function htmlPage(status: number, html: string, cookies: string[] = []): Page {
  return { status, html, cookies };
}

function redirect(location: string, cookies: string[] = []): Page {
  return { status: 303, html: "", location, cookies };
}

async function renderAccount(request: IncomingMessage, session: string, csrfToken: string, options: {
  status?: number; newToken?: string; flash?: string; error?: string; cookies?: string[];
} = {}): Promise<Page> {
  const loaded = await loadAccount(session);
  const cookies = options.cookies ?? [];
  if (loaded.kind === "expired") return redirect("/login", [clearSessionCookie(request), ...cookies]);
  if (loaded.kind === "unavailable") {
    return htmlPage(503, layout("Account", notice("Account unavailable", `<p>The API did not return your account. Try again shortly.</p><a class="button secondary" href="/login">Sign in again</a>`, "error"), "account"), cookies);
  }
  const error = options.error ?? (loaded.tokensFailed ? "API keys could not be loaded. Refresh to try again." : undefined);
  return htmlPage(options.status ?? 200, accountPage({
    csrfToken,
    me: loaded.me,
    tokens: loaded.tokens,
    newToken: options.newToken,
    flash: options.flash,
    error,
    publicApiUrl: publicApiUrl(),
  }), cookies);
}

async function authView(kind: "login" | "signup", csrfToken: string, options: {
  status: number; error?: string; next?: string; cookies?: string[]; values?: { email?: string; displayName?: string; orgSlug?: string; orgKind?: OrgKind };
}): Promise<Page> {
  const providers = await providerState();
  const error = options.error ?? providers.error;
  const frame = { csrfToken, error, githubEnabled: providers.github, authEnabled: providers.auth };
  const html = kind === "login" ? loginPage({ ...frame, next: options.next }) : signupPage({ ...frame, next: options.next, values: options.values });
  return htmlPage(options.status, html, options.cookies ?? []);
}

// --- Route handlers --------------------------------------------------------------------------------------------------

type Context = { request: IncomingMessage; url: URL; cookies: Record<string, string> };

async function accountRoute(context: Context): Promise<Page> {
  const csrf = ensureCsrf(context.request, context.cookies);
  const session = sessionFrom(context.cookies);
  if (!session) return redirect("/login", csrf.cookies);
  const flash = flashMessages[context.url.searchParams.get("flash") ?? ""];
  return renderAccount(context.request, session, csrf.token, { flash, cookies: csrf.cookies });
}

async function loginRoute(context: Context): Promise<Page> {
  const csrf = ensureCsrf(context.request, context.cookies);
  return authView("login", csrf.token, { status: 200, next: safeNext(context.url.searchParams.get("next")), cookies: csrf.cookies });
}

async function signupRoute(context: Context): Promise<Page> {
  const csrf = ensureCsrf(context.request, context.cookies);
  return authView("signup", csrf.token, { status: 200, next: safeNext(context.url.searchParams.get("next")), cookies: csrf.cookies });
}

function normalizeDeviceCode(raw: string | null | undefined): string {
  const cleaned = String(raw ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  return cleaned.length === 8 ? `${cleaned.slice(0, 4)}-${cleaned.slice(4)}` : String(raw ?? "").trim().toUpperCase().slice(0, 12);
}

async function deviceRoute(context: Context): Promise<Page> {
  const csrf = ensureCsrf(context.request, context.cookies);
  const session = sessionFrom(context.cookies);
  const rawCode = normalizeDeviceCode(context.url.searchParams.get("code"));
  const returnPath = rawCode ? `/auth/device?code=${encodeURIComponent(rawCode)}` : "/auth/device";
  if (!session) return redirect(`/login?next=${encodeURIComponent(returnPath)}`, csrf.cookies);
  const loaded = await loadAccount(session);
  if (loaded.kind === "expired") return redirect(`/login?next=${encodeURIComponent(returnPath)}`, [clearSessionCookie(context.request), ...csrf.cookies]);
  if (loaded.kind === "unavailable") {
    return htmlPage(503, layout("Authorize CLI", notice("Account unavailable", `<p>The API did not return your account. Try again shortly.</p><a class="button secondary" href="${escapeHtmlHref(returnPath)}">Try again</a>`, "error"), "account"), csrf.cookies);
  }
  let clientLabel: string | undefined;
  let error: string | undefined;
  let userCode = rawCode;
  if (rawCode) {
    const check = await callApi<{ userCode?: string; clientLabel?: string; status?: string }>("GET", `/api/v1/auth/device?code=${encodeURIComponent(rawCode)}`, { sessionToken: session });
    if (!check) error = "The API is unavailable right now. Try again shortly.";
    else if (check.status === 401) return redirect(`/login?next=${encodeURIComponent(returnPath)}`, [clearSessionCookie(context.request), ...csrf.cookies]);
    else if (!check.ok) error = apiMessage("device", check.status, errorCode(check.data));
    else {
      const info = check.data as { userCode?: string; clientLabel?: string; status?: string };
      userCode = info.userCode ?? rawCode;
      clientLabel = info.clientLabel;
      if (info.status && info.status !== "pending") {
        error = "This CLI sign-in code has already been used or cancelled. Run catizen auth login again.";
      }
    }
  }
  return htmlPage(200, devicePage({ csrfToken: csrf.token, me: loaded.me, userCode, clientLabel, error }), csrf.cookies);
}

function escapeHtmlHref(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
}

async function githubStart(context: Context): Promise<Page> {
  const clientId = (process.env.GITHUB_CLIENT_ID ?? "").trim();
  if (!clientId) {
    return htmlPage(503, layout("GitHub sign-in", notice("GitHub sign-in is not configured", `<p>Set <code>GITHUB_CLIENT_ID</code> on the marketplace server, and the OAuth app secret on the API server, then restart both.</p><a class="button secondary" href="/login">Back to sign in</a>`, "warning")));
  }
  const state = randomBytes(24).toString("base64url");
  const next = safeNext(context.url.searchParams.get("next"));
  const base = (process.env.CATIZEN_GITHUB_OAUTH_BASE_URL || "https://github.com").replace(/\/$/, "");
  const authorize = `${base}/login/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(callbackUrl())}&scope=read:user%20user:email&state=${state}`;
  const cookies = [setCookie(OAUTH_STATE_COOKIE, state, context.request, { maxAge: OAUTH_STATE_MAX_AGE, path: "/auth/github" })];
  if (next) cookies.push(setCookie(OAUTH_NEXT_COOKIE, next, context.request, { maxAge: OAUTH_STATE_MAX_AGE, path: "/auth/github" }));
  return redirect(authorize, cookies);
}

async function githubCallback(context: Context): Promise<Page> {
  const { request, url, cookies } = context;
  const clear = [clearOAuthCookie(request), clearOAuthNextCookie(request)];
  const csrf = ensureCsrf(request, cookies);
  const expected = cookies[OAUTH_STATE_COOKIE];
  const next = safeNext(cookies[OAUTH_NEXT_COOKIE]);
  const state = url.searchParams.get("state");
  if (!expected || !state || !safeEqual(expected, state)) {
    return htmlPage(400, layout("Sign-in expired", notice("Sign-in expired", `<p>This GitHub sign-in link is no longer valid. Start again.</p><a class="button secondary" href="/auth/github/start">Start GitHub sign-in</a>`, "error")), clear);
  }
  if (url.searchParams.get("error")) {
    return authView("login", csrf.token, { status: 200, error: "GitHub sign-in was cancelled.", next, cookies: [...csrf.cookies, ...clear] });
  }
  const code = url.searchParams.get("code") ?? "";
  if (!GITHUB_CODE.test(code)) {
    return authView("login", csrf.token, { status: 400, error: "GitHub did not return a usable code. Start again.", next, cookies: [...csrf.cookies, ...clear] });
  }
  const reply = await callApi<unknown>("POST", "/api/v1/auth/github/exchange", { body: { code, redirectUri: callbackUrl() } });
  const token = reply?.ok ? sessionTokenFrom(reply.data) : undefined;
  if (!token) {
    const status = reply ? failureStatus(reply.status) : 503;
    const message = reply ? apiMessage("github", reply.status, errorCode(reply.data)) : "The API is unavailable right now. Try again shortly.";
    return authView("login", csrf.token, { status: status === 422 ? 401 : status, error: message, next, cookies: [...csrf.cookies, ...clear] });
  }
  return redirect(next ?? "/account", [sessionCookie(token, request), ...clear, ...csrf.cookies]);
}

// --- POST handlers, run only after the CSRF check passes -------------------------------------------------------------

async function postLogin(context: Context, csrfToken: string, form: URLSearchParams): Promise<Page> {
  const email = (form.get("email") ?? "").trim();
  const password = form.get("password") ?? "";
  const next = safeNext(form.get("next"));
  if (!email || email.length > 254 || !password || password.length > 1024) {
    return authView("login", csrfToken, { status: 422, error: "Enter your email and password.", next });
  }
  const reply = await callApi<unknown>("POST", "/api/v1/auth/login", { body: { email, password } });
  if (!reply) return authView("login", csrfToken, { status: 503, error: "The API is unavailable right now. Try again shortly.", next });
  const token = reply.ok ? sessionTokenFrom(reply.data) : undefined;
  if (!token) {
    return authView("login", csrfToken, { status: reply.status === 429 ? 429 : reply.status >= 500 ? 503 : 401, error: apiMessage("login", reply.status, errorCode(reply.data)), next });
  }
  return redirect(next ?? "/account", [sessionCookie(token, context.request)]);
}

async function postSignup(context: Context, csrfToken: string, form: URLSearchParams): Promise<Page> {
  const email = (form.get("email") ?? "").trim();
  const password = form.get("password") ?? "";
  const displayName = (form.get("displayName") ?? "").trim();
  const orgSlug = (form.get("orgSlug") ?? "").trim();
  const rawKind = (form.get("orgKind") ?? "personal").trim();
  const orgKind: OrgKind = rawKind === "team" ? "team" : "personal";
  const next = safeNext(form.get("next"));
  const values = { email, displayName, orgSlug, orgKind };
  let problem: string | undefined;
  if (!EMAIL.test(email) || email.length > 254) problem = "Enter a valid email address.";
  else if (password.length < 8 || password.length > 1024) problem = "Passwords need at least 8 characters.";
  else if (displayName.length > 80) problem = "Display names can be up to 80 characters.";
  else if (orgSlug && !ORG_SLUG.test(orgSlug)) problem = "Workspace slugs use lowercase letters, digits, and dashes, up to 63 characters.";
  else if (rawKind && rawKind !== "personal" && rawKind !== "team") problem = "Choose personal or team workspace type.";
  if (problem) return authView("signup", csrfToken, { status: 422, error: problem, next, values });
  const body: Record<string, string> = { email, password, orgKind };
  if (displayName) body.displayName = displayName;
  if (orgSlug) body.orgSlug = orgSlug;
  const reply = await callApi<unknown>("POST", "/api/v1/auth/register", { body });
  if (!reply) return authView("signup", csrfToken, { status: 503, error: "The API is unavailable right now. Try again shortly.", next, values });
  const token = reply.ok ? sessionTokenFrom(reply.data) : undefined;
  if (!token) {
    const status = reply.status === 409 ? 409 : reply.status >= 500 ? 503 : 422;
    return authView("signup", csrfToken, { status, error: apiMessage("signup", reply.status, errorCode(reply.data)), next, values });
  }
  return redirect(next ?? "/account", [sessionCookie(token, context.request)]);
}

async function postDevice(context: Context, csrfToken: string, form: URLSearchParams): Promise<Page> {
  const session = sessionFrom(context.cookies);
  const userCode = normalizeDeviceCode(form.get("userCode"));
  const decision = (form.get("decision") ?? "approve").trim();
  const orgId = (form.get("orgId") ?? "").trim();
  const returnPath = userCode ? `/auth/device?code=${encodeURIComponent(userCode)}` : "/auth/device";
  if (!session) return redirect(`/login?next=${encodeURIComponent(returnPath)}`);
  const loaded = await loadAccount(session);
  if (loaded.kind === "expired") return redirect(`/login?next=${encodeURIComponent(returnPath)}`, [clearSessionCookie(context.request)]);
  if (loaded.kind === "unavailable") {
    return htmlPage(503, layout("Authorize CLI", notice("Account unavailable", `<p>The API did not return your account. Try again shortly.</p><a class="button secondary" href="${escapeHtmlHref(returnPath)}">Try again</a>`, "error"), "account"));
  }
  if (!userCode) {
    return htmlPage(422, devicePage({ csrfToken, me: loaded.me, userCode: "", selectedOrgId: orgId || undefined, error: "Enter the 8-character code shown in your terminal." }));
  }
  const approve = decision !== "deny";
  if (approve && !isUuid(orgId)) {
    return htmlPage(422, devicePage({ csrfToken, me: loaded.me, userCode, error: "Choose an organization to authorize." }));
  }
  const reply = await callApi<{ status?: string; org?: Organization }>("POST", "/api/v1/auth/device/approve", {
    sessionToken: session,
    body: approve ? { userCode, orgId, approve: true } : { userCode, approve: false },
  });
  if (!reply) return htmlPage(503, devicePage({ csrfToken, me: loaded.me, userCode, selectedOrgId: orgId || undefined, error: "The API is unavailable right now. Try again shortly." }));
  if (reply.status === 401) return redirect(`/login?next=${encodeURIComponent(returnPath)}`, [clearSessionCookie(context.request)]);
  if (!reply.ok) {
    return htmlPage(failureStatus(reply.status), devicePage({ csrfToken, me: loaded.me, userCode, selectedOrgId: orgId || undefined, error: apiMessage("device", reply.status, errorCode(reply.data)) }));
  }
  if (!approve) {
    return htmlPage(200, devicePage({ csrfToken, me: loaded.me, userCode, done: { status: "denied" } }));
  }
  const chosen = (reply.data as { org?: Organization }).org ?? loaded.me.organizations.find((o) => o.id === orgId) ?? { id: orgId, slug: "workspace", role: "member", kind: "team" as const, shareFixesToCommunity: false };
  return htmlPage(200, devicePage({ csrfToken, me: loaded.me, userCode, done: { status: "approved", org: chosen } }));
}

async function postLogout(context: Context): Promise<Page> {
  const session = sessionFrom(context.cookies);
  if (session) await callApi("POST", "/api/v1/auth/logout", { sessionToken: session });
  return redirect("/", [clearSessionCookie(context.request)]);
}

async function postAccount(context: Context, path: string, csrfToken: string, form: URLSearchParams): Promise<Page> {
  const { request, cookies } = context;
  const session = sessionFrom(cookies);
  if (!session) return redirect("/login");

  if (path === "/account/import-community") {
    const reply = await callApi("POST", "/api/v1/community/import", { sessionToken: session, body: {} });
    if (reply?.ok) return redirect("/account?flash=community-imported");
    if (reply?.status === 401) return redirect("/login", [clearSessionCookie(request)]);
    return renderAccount(request, session, csrfToken, { status: reply ? failureStatus(reply.status) : 503, error: "Community fixes could not be imported. Try again shortly." });
  }

  if (path === "/account/orgs") {
    const slug = (form.get("slug") ?? "").trim();
    const rawKind = (form.get("kind") ?? "team").trim();
    const kind: OrgKind = rawKind === "personal" ? "personal" : "team";
    if (!ORG_SLUG.test(slug)) return renderAccount(request, session, csrfToken, { status: 422, error: "Use 1 to 63 lowercase letters, digits, or dashes for the slug." });
    const reply = await callApi("POST", "/api/v1/orgs", { sessionToken: session, body: { slug, kind } });
    if (reply?.ok) return redirect("/account?flash=org-created");
    if (reply?.status === 401) return redirect("/login", [clearSessionCookie(request)]);
    return renderAccount(request, session, csrfToken, { status: reply ? failureStatus(reply.status) : 503, error: reply ? apiMessage("org", reply.status, errorCode(reply.data)) : undefined });
  }

  if (path === "/account/org-sharing") {
    const orgId = (form.get("orgId") ?? "").trim();
    const share = form.get("share") === "1";
    if (!isUuid(orgId)) return renderAccount(request, session, csrfToken, { status: 422, error: "Choose an organization from the list." });
    const reply = await callApi("POST", "/api/v1/auth/org-sharing", { sessionToken: session, body: { orgId, shareFixesToCommunity: share } });
    if (reply?.ok) return redirect("/account?flash=sharing-updated");
    if (reply?.status === 401) return redirect("/login", [clearSessionCookie(request)]);
    return renderAccount(request, session, csrfToken, { status: reply ? failureStatus(reply.status) : 503, error: reply ? apiMessage("sharing", reply.status, errorCode(reply.data)) : undefined });
  }

  if (path === "/account/active-org") {
    const orgId = (form.get("orgId") ?? "").trim();
    if (!isUuid(orgId)) return renderAccount(request, session, csrfToken, { status: 422, error: "Choose an organization from the list." });
    const reply = await callApi("POST", "/api/v1/auth/active-org", { sessionToken: session, body: { orgId } });
    if (reply?.ok) return redirect("/account?flash=org-switched");
    if (reply?.status === 401) return redirect("/login", [clearSessionCookie(request)]);
    return renderAccount(request, session, csrfToken, { status: reply ? failureStatus(reply.status) : 503, error: reply ? apiMessage("switch", reply.status, errorCode(reply.data)) : undefined });
  }

  if (path === "/account/tokens") {
    const label = (form.get("label") ?? "").trim();
    if (!label || label.length > 80) return renderAccount(request, session, csrfToken, { status: 422, error: "Enter a label of up to 80 characters." });
    const reply = await callApi<{ token?: unknown }>("POST", "/api/v1/tokens", { sessionToken: session, body: { label } });
    if (reply?.status === 401) return redirect("/login", [clearSessionCookie(request)]);
    const minted = reply?.ok ? (reply.data as { token?: unknown }).token : undefined;
    if (typeof minted !== "string" || !API_KEY_SHAPE.test(minted)) {
      return renderAccount(request, session, csrfToken, { status: reply ? failureStatus(reply.status) : 503, error: reply ? apiMessage("token", reply.status, errorCode(reply.data)) : undefined });
    }
    // The raw key is rendered once in this response only. It is never placed in a URL, a cookie, or a redirect.
    return renderAccount(request, session, csrfToken, { newToken: minted, flash: "New API key minted." });
  }

  // /account/tokens/revoke
  const tokenId = (form.get("tokenId") ?? "").trim();
  if (!TOKEN_ID.test(tokenId)) return renderAccount(request, session, csrfToken, { status: 422, error: "That key could not be found." });
  const reply = await callApi("POST", `/api/v1/tokens/${encodeURIComponent(tokenId)}/revoke`, { sessionToken: session });
  if (reply?.ok) return redirect("/account?flash=token-revoked");
  if (reply?.status === 401) return redirect("/login", [clearSessionCookie(request)]);
  return renderAccount(request, session, csrfToken, { status: reply ? failureStatus(reply.status) : 503, error: reply ? apiMessage("revoke", reply.status, errorCode(reply.data)) : undefined });
}

/** Runs one POST after its CSRF check. Bodies are read first so a too-large or forged form never reaches a handler. */
async function handleForm(context: Context): Promise<Page> {
  const form = await readForm(context.request);
  if (form === "too-large") {
    return htmlPage(413, layout("Form too large", notice("Form too large", `<p>The submitted form exceeds the size limit. Refresh the page and try again.</p><a class="button secondary" href="/explore">Back to Explore</a>`, "error")));
  }
  const submitted = form.get("_csrf");
  if (!csrfMatches(context.cookies, submitted)) {
    return htmlPage(403, layout("Request rejected", notice("This form has expired", `<p>Refresh the page and submit the form again.</p><a class="button secondary" href="/explore">Back to Explore</a>`, "error")));
  }
  const { pathname } = context.url;
  const csrfToken = submitted as string;
  if (pathname === "/login") return postLogin(context, csrfToken, form);
  if (pathname === "/signup") return postSignup(context, csrfToken, form);
  if (pathname === "/auth/device") return postDevice(context, csrfToken, form);
  if (pathname === "/logout") return postLogout(context);
  return postAccount(context, pathname, csrfToken, form);
}

// --- Signed-in viewer for the shared nav -------------------------------------------------------------------------------

const VIEWER_TTL_MS = 60_000;
const viewerCache = new Map<string, { viewer: Viewer | undefined; expires: number }>();

/** Looks up who owns the session cookie so every page can show the signed-in state. Cached briefly per session; never throws. */
async function viewerFor(cookies: Record<string, string>): Promise<Viewer | undefined> {
  const session = sessionFrom(cookies);
  if (!session) return undefined;
  const key = createHash("sha256").update(session).digest("hex");
  const now = Date.now();
  const hit = viewerCache.get(key);
  if (hit && hit.expires > now) return hit.viewer;
  let viewer: Viewer | undefined;
  try {
    const me = await callApi<Me>("GET", "/api/v1/auth/me", { sessionToken: session });
    const data = me?.ok ? (me.data as Me) : undefined;
    if (data?.user) {
      const { user, organizations, activeOrgId } = data;
      const org = organizations?.find((o) => o.id === activeOrgId) ?? organizations?.[0];
      viewer = { name: user.displayName || user.githubLogin || user.email, email: user.email, orgName: org?.slug };
    } else if (me && me.status !== 401) {
      return undefined; // transient API failure: don't cache
    }
  } catch {
    return undefined;
  }
  if (viewerCache.size > 5000) viewerCache.clear();
  viewerCache.set(key, { viewer, expires: now + VIEWER_TTL_MS });
  return viewer;
}

// --- GET route table -------------------------------------------------------------------------------------------------

async function route(context: Context): Promise<Page> {
  const { url } = context;
  const { pathname } = url;
  if (pathname === "/") return homePage();
  if (pathname === "/explore") return explore(url);
  if (pathname === "/fixes") return fixesPage(url);
  if (pathname.startsWith("/vaccines/")) return vaccineDetail(segment(pathname, "/vaccines/"));
  if (pathname === "/repositories") return repositoriesPage();
  if (pathname.startsWith("/repositories/")) return repositoryPage(segment(pathname, "/repositories/") ?? "");
  if (pathname === "/jobs") return jobsPage(url);
  if (pathname.startsWith("/jobs/")) return jobPage(segment(pathname, "/jobs/") ?? "");
  if (pathname.startsWith("/runs/")) return runPage(segment(pathname, "/runs/") ?? "");
  if (pathname === "/patches") return patchLookupPage(url);
  if (pathname.startsWith("/patches/")) return patchPage(segment(pathname, "/patches/") ?? "", url.searchParams.get("digest"));
  if (pathname === "/publish") return publishPage(url);
  if (pathname === "/login") return loginRoute(context);
  if (pathname === "/signup") return signupRoute(context);
  if (pathname === "/auth/device") return deviceRoute(context);
  if (pathname === "/auth/github/start") return githubStart(context);
  if (pathname === "/auth/github/callback") return githubCallback(context);
  if (pathname === "/account") return accountRoute(context);
  return notFoundPage();
}

// --- Observability ---------------------------------------------------------------------------------------------------

const exactRoutes = new Set(["/", "/explore", "/fixes", "/repositories", "/jobs", "/patches", "/publish", "/login", "/signup", "/logout", "/account",
  "/account/orgs", "/account/active-org", "/account/org-sharing", "/account/tokens", "/account/tokens/revoke", "/account/import-community",
  "/auth/device", "/auth/github/start", "/auth/github/callback",
  "/healthz", "/readyz", "/metrics"]);
const templateRoutes: [string, string][] = [
  ["/vaccines/", "/vaccines/:digest"], ["/repositories/", "/repositories/:id"], ["/jobs/", "/jobs/:id"], ["/runs/", "/runs/:id"], ["/patches/", "/patches/:id"],
];

/** Maps a path to a fixed route template so that metric labels cannot grow with attacker-chosen URLs. */
function routeLabel(pathname: string): string {
  if (exactRoutes.has(pathname)) return pathname;
  for (const [prefix, label] of templateRoutes) if (pathname.startsWith(prefix)) return label;
  return "other";
}

const methodLabel = (method: string): string => method === "GET" || method === "POST" ? method : "OTHER";
const requestCounts = new Map<string, number>();

function countRequest(method: string, pathname: string, status: number): void {
  const key = `catizen_marketplace_requests_total{method="${methodLabel(method)}",route="${routeLabel(pathname)}",status="${status}"}`;
  requestCounts.set(key, (requestCounts.get(key) ?? 0) + 1);
}

function metricsText(): string {
  const lines = [
    "# HELP catizen_marketplace_requests_total Requests answered by the marketplace, by method, route template, and status.",
    "# TYPE catizen_marketplace_requests_total counter",
    ...[...requestCounts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => `${key} ${count}`),
    "# HELP catizen_marketplace_uptime_seconds Seconds since the marketplace process started.",
    "# TYPE catizen_marketplace_uptime_seconds gauge",
    `catizen_marketplace_uptime_seconds ${((Date.now() - startedAt) / 1000).toFixed(3)}`,
  ];
  return `${lines.join("\n")}\n`;
}

function sendJson(request: IncomingMessage, response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { ...responseSecurityHeaders(request), "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readiness(): Promise<boolean> {
  const reply = await callApi<{ ready?: unknown }>("GET", "/healthz");
  return Boolean(reply?.ok && (reply.data as { ready?: unknown }).ready === true);
}

// --- Server ----------------------------------------------------------------------------------------------------------

function write(request: IncomingMessage, response: ServerResponse, page: Page, pathname: string): void {
  const headers: Record<string, string | string[]> = { ...responseSecurityHeaders(request), "cache-control": cacheFor(pathname) };
  if (page.cookies?.length) headers["set-cookie"] = page.cookies;
  if (page.location) {
    response.writeHead(page.status, { ...headers, location: page.location });
    response.end();
    return;
  }
  response.writeHead(page.status, { ...headers, "content-type": "text/html; charset=utf-8" });
  response.end(page.html);
}

const server = createServer(async (request, response) => {
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", "http://localhost");
  response.on("finish", () => countRequest(method, url.pathname, response.statusCode));

  if (method === "GET" && url.pathname === "/healthz") return sendJson(request, response, 200, { ok: true });
  if (method === "GET" && url.pathname === "/readyz") {
    const ready = await readiness();
    return sendJson(request, response, ready ? 200 : 503, { ready });
  }
  if (method === "GET" && url.pathname === "/metrics") {
    response.writeHead(200, { ...responseSecurityHeaders(request), "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" });
    response.end(metricsText());
    return;
  }

  const cookies = parseCookies(request.headers.cookie);
  const context: Context = { request, url, cookies };

  if (method === "POST" && postPaths.has(url.pathname)) {
    try {
      const viewer = url.pathname === "/logout" ? undefined : await viewerFor(cookies);
      write(request, response, await viewerContext.run(viewer, () => handleForm(context)), url.pathname);
    } catch {
      write(request, response, { status: 500, html: layout("Marketplace error", `<section class="notice error" role="alert"><h1>Marketplace error</h1><p>The page could not be processed. Try again later.</p><a class="button" href="/explore">Explore vaccines</a></section>`) }, url.pathname);
    }
    return;
  }

  // POST-only paths answer GET with 405 too, so a browser's stray GET is explicit rather than a misleading 404.
  if (method !== "GET" || (postPaths.has(url.pathname) && !getAndPostPaths.has(url.pathname))) {
    response.writeHead(405, {
      ...responseSecurityHeaders(request),
      allow: allowFor(url.pathname),
      "content-type": "text/html; charset=utf-8",
      "cache-control": cacheFor(url.pathname),
    });
    response.end(layout("Method not allowed", `<section class="notice"><h1>Method not allowed</h1><p>This page accepts GET requests.</p></section>`));
    return;
  }

  let page: Page;
  try {
    const viewer = await viewerFor(cookies);
    page = await viewerContext.run(viewer, () => route(context));
  } catch {
    // Route handlers already map registry failures. Anything left is an internal fault, reported without detail.
    page = { status: 500, html: layout("Marketplace error", `<section class="notice error" role="alert"><h1>Marketplace error</h1><p>The page could not be rendered. Try again later.</p><a class="button" href="/explore">Explore vaccines</a></section>`) };
  }
  write(request, response, page, url.pathname);
});

server.listen(port, host, () => {
  console.log(`Catizen Marketplace listening on http://${host}:${port}`);
});
