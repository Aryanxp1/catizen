import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type pg from "pg";
import { authEvent } from "./telemetry.ts";
import { sieProxyEnabled } from "./sie-proxy.ts";
import { communitySeedEnabled, seedCommunityFixesForOrg } from "./community.ts";

export class AuthError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}
export type OrgKind = "personal" | "team";
export type OrgSummary = { id: string; slug: string; role: string; kind: OrgKind; shareFixesToCommunity: boolean };

type Result = { status: number; body: unknown };
const ok = (body: unknown, status = 200): Result => ({ status, body });
const enabled = () => process.env.CATIZEN_SELF_SERVE_AUTH === "1";
const sessionHash = (token: string) => createHash("sha256").update(token).digest();
const slugPattern = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const scopesAllowed = ["read", "fixes:read", "fixes:write", "inference:use", "jobs:write", "registry:write", "registry:approve"];
const defaultScopes = ["read", "fixes:read", "fixes:write", "inference:use", "jobs:write", "registry:write"];
const DEVICE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const DEVICE_TTL_SECONDS = 900;
const DEVICE_POLL_INTERVAL_SECONDS = 2;

function bad(message: string): never { throw new AuthError(422, "INVALID_INPUT", message); }
function bodyObject(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) bad("Expected a JSON object");
  return value as Record<string, unknown>;
}
async function readBody(req: IncomingMessage, allowEmpty = false) {
  const parts: Buffer[] = []; let size = 0;
  for await (const part of req) { const b = Buffer.from(part); size += b.length; if (size > 1024 * 1024) throw new AuthError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB"); parts.push(b); }
  const raw = Buffer.concat(parts).toString("utf8").trim();
  if (allowEmpty && !raw) return {} as Record<string, unknown>;
  try { return bodyObject(JSON.parse(raw)); } catch (e) { if (e instanceof AuthError) throw e; throw new AuthError(400, "INVALID_JSON", "Request body must be valid JSON"); }
}
function validateEmail(value: unknown) { if (typeof value !== "string") bad("Email is required"); const email = value.trim().toLowerCase(); if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad("Email is invalid"); return email; }
function validateSlug(value: unknown) { if (typeof value !== "string" || !slugPattern.test(value)) bad("Organization slug is invalid"); return value; }
function parseOrgKind(value: unknown, fallback: OrgKind): OrgKind {
  if (value === undefined || value === null || value === "") return fallback;
  if (value === "personal" || value === "team") return value;
  bad("Organization type must be personal or team");
}
function normalizeUserCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== 8) return null;
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}
function generateUserCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) out += DEVICE_ALPHABET[bytes[i]! % DEVICE_ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}
function sessionToken() { return `imns_${randomBytes(24).toString("base64url")}`; }
function publicWebOrigin(): string {
  return (process.env.CATIZEN_PUBLIC_URL || "https://catizen.local").replace(/\/$/, "");
}

async function createSession(client: pg.Pool | pg.PoolClient, userId: string, orgId: string | null) {
  const token = sessionToken(), expiresAt = new Date(Date.now() + 30 * 86400_000);
  await client.query("INSERT INTO catizen.user_sessions(token_hash,user_id,active_org_id,expires_at) VALUES($1,$2,$3,$4)", [sessionHash(token), userId, orgId, expiresAt]);
  return { token, expiresAt };
}

async function organizations(client: pg.Pool | pg.PoolClient, userId: string): Promise<OrgSummary[]> {
  try {
    const { rows } = await client.query(
      `SELECT o.id, o.slug, m.role, o.kind, o.share_fixes_to_community AS "shareFixesToCommunity"
       FROM catizen.memberships m JOIN catizen.organizations o ON o.id=m.org_id
       WHERE m.user_id=$1 ORDER BY (o.kind = 'personal') DESC, o.slug`,
      [userId],
    );
    return rows as OrgSummary[];
  } catch (error) {
    if ((error as { code?: string }).code !== "42703") throw error;
    const { rows } = await client.query(
      `SELECT o.id, o.slug, m.role FROM catizen.memberships m JOIN catizen.organizations o ON o.id=m.org_id WHERE m.user_id=$1 ORDER BY o.slug`,
      [userId],
    );
    return (rows as { id: string; slug: string; role: string }[]).map((row) => ({ ...row, kind: "team" as const, shareFixesToCommunity: false }));
  }
}

async function createOrganization(client: pg.PoolClient, slug: string, kind: OrgKind): Promise<{ id: string; slug: string; kind: OrgKind; shareFixesToCommunity: boolean }> {
  const share = kind === "personal";
  try {
    const { rows: [org] } = await client.query(
      `INSERT INTO catizen.organizations(slug, kind, share_fixes_to_community)
       VALUES($1, $2, $3)
       RETURNING id, slug, kind, share_fixes_to_community AS "shareFixesToCommunity"`,
      [slug, kind, share],
    );
    return org as { id: string; slug: string; kind: OrgKind; shareFixesToCommunity: boolean };
  } catch (error) {
    if ((error as { code?: string }).code !== "42703") throw error;
    const { rows: [org] } = await client.query("INSERT INTO catizen.organizations(slug) VALUES($1) RETURNING id,slug", [slug]);
    return { ...(org as { id: string; slug: string }), kind: "team", shareFixesToCommunity: false };
  }
}

async function requireSession(pool: pg.Pool, req: IncomingMessage) {
  const token = req.headers["x-catizen-session"];
  if (typeof token !== "string" || !token.startsWith("imns_")) throw new AuthError(401, "SESSION_REQUIRED", "A valid session is required");
  const { rows: [session] } = await pool.query(`SELECT s.user_id,s.active_org_id,s.expires_at,coalesce(c.email,i.email) AS email,coalesce(c.display_name,i.login) AS display_name,i.login FROM catizen.user_sessions s JOIN catizen.users u ON u.id=s.user_id LEFT JOIN catizen.user_credentials c ON c.user_id=u.id LEFT JOIN catizen.user_identities i ON i.user_id=u.id AND i.provider='github' WHERE s.token_hash=$1`, [sessionHash(token)]);
  if (!session || new Date(session.expires_at).getTime() <= Date.now()) throw new AuthError(401, "SESSION_REQUIRED", "A valid session is required");
  return { ...session, organizations: await organizations(pool, session.user_id) };
}

async function membership(pool: pg.Pool | pg.PoolClient, userId: string, orgId: string) {
  const { rows: [row] } = await pool.query("SELECT role FROM catizen.memberships WHERE user_id=$1 AND org_id=$2", [userId, orgId]);
  if (!row) throw new AuthError(403, "ORG_FORBIDDEN", "You are not a member of this organization");
  return row.role as string;
}

function userPayload(s: any) { return { id: s.user_id ?? s.id, email: s.email ?? null, displayName: s.display_name ?? s.displayName ?? s.login ?? "GitHub user", ...(s.githubLogin || s.login ? { githubLogin: s.githubLogin ?? s.login } : {}) }; }

async function loadUserAndOrg(client: pg.Pool | pg.PoolClient, userId: string, orgId: string): Promise<{ user: ReturnType<typeof userPayload>; org: OrgSummary }> {
  const { rows: [profile] } = await client.query(
    `SELECT u.id AS user_id, coalesce(c.email, i.email) AS email, coalesce(c.display_name, i.login) AS display_name, i.login
     FROM catizen.users u
     LEFT JOIN catizen.user_credentials c ON c.user_id = u.id
     LEFT JOIN catizen.user_identities i ON i.user_id = u.id AND i.provider = 'github'
     WHERE u.id = $1`,
    [userId],
  );
  if (!profile) throw new AuthError(401, "UNAUTHORIZED", "Account no longer exists");
  const orgs = await organizations(client, userId);
  const org = orgs.find((item) => item.id === orgId);
  if (!org) throw new AuthError(403, "ORG_FORBIDDEN", "You are no longer a member of this organization");
  return { user: userPayload(profile), org };
}

export async function whoamiPayload(pool: pg.Pool, actor: { userId: string; orgId: string; scopes: string[] }) {
  const { user, org } = await loadUserAndOrg(pool, actor.userId, actor.orgId);
  return { user, org, scopes: actor.scopes, sieProxyEnabled: sieProxyEnabled() };
}

export async function revokeSelfToken(pool: pg.Pool, rawToken: string) {
  await pool.query("UPDATE catizen.api_tokens SET revoked_at=coalesce(revoked_at,now()) WHERE token_hash=$1", [sessionHash(rawToken)]);
  authEvent("cli_logout");
  return { ok: true };
}

export async function handleAuthRoute(pool: pg.Pool, req: IncomingMessage, pathname: string, searchParams: URLSearchParams): Promise<Result | null> {
  if (pathname === "/api/v1/auth/providers" && req.method === "GET") {
    const self = enabled(); return ok({ enabled: self, password: self, github: self && Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) });
  }
  const paths = [
    "/api/v1/auth/register", "/api/v1/auth/login", "/api/v1/auth/github/exchange", "/api/v1/auth/logout",
    "/api/v1/auth/me", "/api/v1/auth/active-org", "/api/v1/auth/org-sharing",
    "/api/v1/auth/device/start", "/api/v1/auth/device", "/api/v1/auth/device/approve", "/api/v1/auth/device/poll",
    "/api/v1/orgs", "/api/v1/tokens", "/api/v1/community/import",
  ];
  const revokePath = /^\/api\/v1\/tokens\/([^/]+)(?:\/revoke)?$/.exec(pathname);
  if (!paths.includes(pathname) && !revokePath) return null;
  if (pathname !== "/api/v1/auth/providers" && !enabled()) throw new AuthError(503, "SELF_SERVE_AUTH_DISABLED", "Self-serve authentication is disabled");

  if (pathname === "/api/v1/auth/register" && req.method === "POST") {
    const input = await readBody(req), email = validateEmail(input.email), password = input.password;
    if (typeof password !== "string" || password.length < 8 || password.length > 200) bad("Password must contain 8 to 200 characters");
    const displayName = input.displayName === undefined ? email.split("@")[0]!.slice(0, 120) : input.displayName;
    if (typeof displayName !== "string" || displayName.length < 1 || displayName.length > 120) bad("Display name must contain 1 to 120 characters");
    const orgKind = parseOrgKind(input.orgKind ?? input.accountType, "personal");
    let slug = input.orgSlug === undefined ? `${email.split("@")[0]!.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 38) || "user"}-${randomBytes(3).toString("hex")}` : validateSlug(input.orgSlug);
    const salt = randomBytes(16), hash = scryptSync(password, salt, 64), client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: [user] } = await client.query("INSERT INTO catizen.users(subject) VALUES($1) RETURNING id", [`email:${email}`]);
      await client.query("INSERT INTO catizen.user_credentials(user_id,email,display_name,password_salt,password_hash) VALUES($1,$2,$3,$4,$5)", [user.id, email, displayName, salt, hash]);
      if (input.orgSlug === undefined) {
        for (let i = 0; i < 5; i++) { const exists = await client.query("SELECT 1 FROM catizen.organizations WHERE slug=$1", [slug]); if (!exists.rowCount) break; slug = `${email.split("@")[0]!.replace(/[^a-z0-9-]/g, "-").slice(0, 35)}-${randomBytes(4).toString("hex")}`; }
      }
      const org = await createOrganization(client, slug, orgKind);
      await client.query("INSERT INTO catizen.memberships(org_id,user_id,role) VALUES($1,$2,'admin')", [org.id, user.id]);
      const session = await createSession(client, user.id, org.id);
      const orgs: OrgSummary[] = [{ id: org.id, slug: org.slug, role: "admin", kind: org.kind, shareFixesToCommunity: org.shareFixesToCommunity }];
      await client.query("COMMIT"); authEvent("register");
      if (communitySeedEnabled()) await seedCommunityFixesForOrg(pool, org.id, user.id).catch(() => undefined);
      return ok({ sessionToken: session.token, expiresAt: session.expiresAt, user: { id: user.id, email, displayName }, activeOrgId: org.id, organizations: orgs }, 201);
    } catch (e) { await client.query("ROLLBACK").catch(() => undefined); throw e; } finally { client.release(); }
  }

  if (pathname === "/api/v1/auth/login" && req.method === "POST") {
    const input = await readBody(req), email = validateEmail(input.email);
    const { rows: [cred] } = await pool.query("SELECT user_id,email,display_name,password_salt,password_hash FROM catizen.user_credentials WHERE email=$1", [email]);
    const candidate = typeof input.password === "string" && input.password.length <= 200 ? scryptSync(input.password, cred?.password_salt ?? Buffer.alloc(16), 64) : Buffer.alloc(64);
    if (!cred || !timingSafeEqual(candidate, cred.password_hash)) { authEvent("login_failure"); throw new AuthError(401, "INVALID_CREDENTIALS", "Email or password is incorrect"); }
    const orgs = await organizations(pool, cred.user_id), orgId = orgs[0]?.id ?? null, session = await createSession(pool, cred.user_id, orgId);
    authEvent("login"); return ok({ sessionToken: session.token, expiresAt: session.expiresAt, user: { id: cred.user_id, email: cred.email, displayName: cred.display_name }, activeOrgId: orgId, organizations: orgs });
  }

  if (pathname === "/api/v1/auth/github/exchange" && req.method === "POST") {
    if (!process.env.GITHUB_CLIENT_ID || !process.env.GITHUB_CLIENT_SECRET) throw new AuthError(503, "GITHUB_OAUTH_DISABLED", "GitHub OAuth is not configured");
    const input = await readBody(req); if (typeof input.code !== "string" || !input.code) bad("OAuth code is required");
    const oauthBase = (process.env.CATIZEN_GITHUB_OAUTH_BASE_URL || "https://github.com").replace(/\/$/, ""), apiBase = (process.env.CATIZEN_GITHUB_API_BASE_URL || "https://api.github.com").replace(/\/$/, "");
    const tokenResponse = await fetch(`${oauthBase}/login/oauth/access_token`, { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify({ client_id: process.env.GITHUB_CLIENT_ID, client_secret: process.env.GITHUB_CLIENT_SECRET, code: input.code, ...(typeof input.redirectUri === "string" ? { redirect_uri: input.redirectUri } : {}) }) });
    const token = await tokenResponse.json() as any; if (!token.access_token) throw new AuthError(401, "GITHUB_OAUTH_FAILED", "GitHub authorization failed");
    const profileResponse = await fetch(`${apiBase}/user`, { headers: { authorization: `Bearer ${token.access_token}`, "user-agent": "Catizen", accept: "application/json" } });
    if (!profileResponse.ok) throw new AuthError(401, "GITHUB_OAUTH_FAILED", "GitHub profile could not be loaded");
    const profile = await profileResponse.json() as any; if (!profile.id || typeof profile.login !== "string") bad("GitHub profile is invalid");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const subject = `github:${profile.id}`;
      let { rows: [user] } = await client.query("INSERT INTO catizen.users(subject) VALUES($1) ON CONFLICT(subject) DO NOTHING RETURNING id", [subject]);
      if (!user) ({ rows: [user] } = await client.query("SELECT id FROM catizen.users WHERE subject=$1", [subject]));
      await client.query("INSERT INTO catizen.user_identities(provider,provider_user_id,user_id,login,email) VALUES('github',$1,$2,$3,$4) ON CONFLICT(provider,provider_user_id) DO UPDATE SET login=EXCLUDED.login,email=EXCLUDED.email", [String(profile.id), user.id, profile.login, profile.email ?? null]);
      let orgs = await organizations(client, user.id);
      const createdOrg = !orgs.length;
      if (createdOrg) {
        const slug = `${profile.login.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 35) || "github"}-${randomBytes(3).toString("hex")}`;
        const org = await createOrganization(client, slug, "personal");
        await client.query("INSERT INTO catizen.memberships(org_id,user_id,role) VALUES($1,$2,'admin')", [org.id, user.id]);
        orgs = [{ id: org.id, slug: org.slug, role: "admin", kind: org.kind, shareFixesToCommunity: org.shareFixesToCommunity }];
      }
      const session = await createSession(client, user.id, orgs[0]?.id ?? null); await client.query("COMMIT"); authEvent("github_login");
      if (createdOrg && communitySeedEnabled()) await seedCommunityFixesForOrg(pool, orgs[0]!.id, user.id).catch(() => undefined);
      return ok({ sessionToken: session.token, expiresAt: session.expiresAt, user: { id: user.id, email: profile.email ?? null, displayName: profile.name || profile.login, githubLogin: profile.login }, activeOrgId: orgs[0]?.id ?? null, organizations: orgs });
    } catch (e) { await client.query("ROLLBACK").catch(() => undefined); throw e; } finally { client.release(); }
  }

  if (pathname === "/api/v1/auth/logout" && req.method === "POST") {
    const token = req.headers["x-catizen-session"]; if (typeof token === "string") await pool.query("DELETE FROM catizen.user_sessions WHERE token_hash=$1", [sessionHash(token)]); authEvent("logout"); return ok({ ok: true });
  }

  if (pathname === "/api/v1/auth/me" && req.method === "GET") {
    const s = await requireSession(pool, req);
    return ok({ user: userPayload({ ...s, user_id: s.user_id }), activeOrgId: s.active_org_id, organizations: s.organizations, sieProxyEnabled: sieProxyEnabled() });
  }

  if (pathname === "/api/v1/orgs" && req.method === "POST") {
    const s = await requireSession(pool, req), input = await readBody(req), slug = validateSlug(input.slug);
    const orgKind = parseOrgKind(input.kind ?? input.orgKind, "team");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const org = await createOrganization(client, slug, orgKind);
      await client.query("INSERT INTO catizen.memberships(org_id,user_id,role) VALUES($1,$2,'admin')", [org.id, s.user_id]);
      await client.query("UPDATE catizen.user_sessions SET active_org_id=$1 WHERE token_hash=$2", [org.id, sessionHash(String(req.headers["x-catizen-session"]))]);
      await client.query("COMMIT");
      if (communitySeedEnabled()) await seedCommunityFixesForOrg(pool, org.id, s.user_id).catch(() => undefined);
      return ok({ org: { id: org.id, slug: org.slug, role: "admin", kind: org.kind, shareFixesToCommunity: org.shareFixesToCommunity }, activeOrgId: org.id }, 201);
    } catch (e) { await client.query("ROLLBACK").catch(() => undefined); throw e; } finally { client.release(); }
  }

  if (pathname === "/api/v1/auth/org-sharing" && req.method === "POST") {
    const s = await requireSession(pool, req), input = await readBody(req);
    const orgId = typeof input.orgId === "string" ? input.orgId : s.active_org_id;
    if (!orgId || !uuidPattern.test(orgId)) bad("orgId is required");
    if (typeof input.shareFixesToCommunity !== "boolean") bad("shareFixesToCommunity must be a boolean");
    const role = await membership(pool, s.user_id, orgId);
    if (role !== "admin") throw new AuthError(403, "ORG_FORBIDDEN", "Only organization admins can change community sharing");
    await pool.query("UPDATE catizen.organizations SET share_fixes_to_community=$2 WHERE id=$1", [orgId, input.shareFixesToCommunity]);
    return ok({ orgId, shareFixesToCommunity: input.shareFixesToCommunity });
  }

  if (pathname === "/api/v1/auth/device/start" && req.method === "POST") {
    const input = await readBody(req, true);
    const rawLabel = typeof input.clientLabel === "string" ? input.clientLabel.trim() : "Catizen CLI";
    const clientLabel = (rawLabel || "Catizen CLI").slice(0, 120);
    const deviceCode = `imnd_${randomBytes(24).toString("base64url")}`;
    const expiresAt = new Date(Date.now() + DEVICE_TTL_SECONDS * 1000);
    let userCode = "";
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = generateUserCode();
      try {
        await pool.query(
          "INSERT INTO catizen.device_authorizations(device_code_hash, user_code, client_label, expires_at) VALUES($1, $2, $3, $4)",
          [sessionHash(deviceCode), candidate, clientLabel, expiresAt],
        );
        userCode = candidate;
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== "23505") throw error;
      }
    }
    if (!userCode) throw new AuthError(503, "DEVICE_START_FAILED", "Could not allocate a sign-in code. Try again.");
    authEvent("device_start");
    const verificationPath = `/auth/device?code=${encodeURIComponent(userCode)}`;
    return ok({
      deviceCode,
      userCode,
      verificationPath,
      verificationUrl: `${publicWebOrigin()}${verificationPath}`,
      expiresIn: DEVICE_TTL_SECONDS,
      interval: DEVICE_POLL_INTERVAL_SECONDS,
    }, 201);
  }

  if (pathname === "/api/v1/auth/device" && req.method === "GET") {
    await requireSession(pool, req);
    const userCode = normalizeUserCode(searchParams.get("code"));
    if (!userCode) throw new AuthError(422, "DEVICE_CODE_INVALID", "Enter the 8-character sign-in code shown in your terminal");
    const { rows: [row] } = await pool.query(
      `SELECT user_code AS "userCode", client_label AS "clientLabel", status, expires_at AS "expiresAt"
       FROM catizen.device_authorizations WHERE user_code=$1`,
      [userCode],
    );
    if (!row || new Date(row.expiresAt).getTime() <= Date.now()) {
      throw new AuthError(404, "DEVICE_CODE_INVALID", "This sign-in code is invalid or has expired");
    }
    return ok(row);
  }

  if (pathname === "/api/v1/auth/device/approve" && req.method === "POST") {
    const s = await requireSession(pool, req), input = await readBody(req);
    const userCode = normalizeUserCode(input.userCode);
    if (!userCode) bad("Enter the 8-character sign-in code shown in your terminal");
    const approve = input.approve !== false;
    if (!approve) {
      const updated = await pool.query(
        "UPDATE catizen.device_authorizations SET status='denied' WHERE user_code=$1 AND status='pending' AND expires_at > now() RETURNING user_code",
        [userCode],
      );
      if (!updated.rowCount) throw new AuthError(404, "DEVICE_CODE_INVALID", "This sign-in code is invalid, already used, or has expired");
      authEvent("device_denied");
      return ok({ status: "denied" });
    }
    const orgId = typeof input.orgId === "string" ? input.orgId : s.active_org_id;
    if (!orgId || !uuidPattern.test(orgId)) bad("Choose an organization to authorize");
    const org = (s.organizations as OrgSummary[]).find((item) => item.id === orgId);
    if (!org) throw new AuthError(403, "ORG_FORBIDDEN", "You are not a member of this organization");
    const updated = await pool.query(
      `UPDATE catizen.device_authorizations
       SET status='approved', user_id=$2, org_id=$3, approved_at=now()
       WHERE user_code=$1 AND status='pending' AND expires_at > now()
       RETURNING user_code`,
      [userCode, s.user_id, orgId],
    );
    if (!updated.rowCount) throw new AuthError(404, "DEVICE_CODE_INVALID", "This sign-in code is invalid, already used, or has expired");
    await pool.query("UPDATE catizen.user_sessions SET active_org_id=$1 WHERE token_hash=$2", [orgId, sessionHash(String(req.headers["x-catizen-session"]))]);
    authEvent("device_approved");
    return ok({ status: "approved", org });
  }

  if (pathname === "/api/v1/auth/device/poll" && req.method === "POST") {
    const input = await readBody(req);
    if (typeof input.deviceCode !== "string" || !input.deviceCode.startsWith("imnd_")) bad("deviceCode is required");
    const hash = sessionHash(input.deviceCode);
    const { rows: [row] } = await pool.query(
      "SELECT status, user_id, org_id, client_label, expires_at FROM catizen.device_authorizations WHERE device_code_hash=$1",
      [hash],
    );
    if (!row || new Date(row.expires_at).getTime() <= Date.now()) {
      throw new AuthError(400, "DEVICE_CODE_EXPIRED", "Sign-in code expired. Run catizen auth login again.");
    }
    if (row.status === "pending") return ok({ status: "pending" }, 202);
    if (row.status === "denied") throw new AuthError(403, "DEVICE_DENIED", "Sign-in was denied in the browser.");
    if (row.status === "consumed") throw new AuthError(410, "DEVICE_CODE_CONSUMED", "Sign-in code has already been used.");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: [claimed] } = await client.query(
        `UPDATE catizen.device_authorizations
         SET status='consumed'
         WHERE device_code_hash=$1 AND status='approved' AND expires_at > now()
         RETURNING user_id, org_id, client_label`,
        [hash],
      );
      if (!claimed) throw new AuthError(410, "DEVICE_CODE_CONSUMED", "Sign-in code has already been used.");
      const { user, org } = await loadUserAndOrg(client, claimed.user_id, claimed.org_id);
      const raw = `imn_${randomBytes(24).toString("base64url")}`, prefix = raw.slice(0, 12);
      const label = String(claimed.client_label || "Catizen CLI").slice(0, 120);
      await client.query(
        "INSERT INTO catizen.api_tokens(token_hash,user_id,org_id,scopes,label,token_prefix) VALUES($1,$2,$3,$4,$5,$6)",
        [sessionHash(raw), claimed.user_id, claimed.org_id, defaultScopes, label, prefix],
      );
      await client.query("COMMIT");
      authEvent("device_login");
      return ok({ status: "approved", token: raw, user, org });
    } catch (e) { await client.query("ROLLBACK").catch(() => undefined); throw e; } finally { client.release(); }
  }

  if (pathname === "/api/v1/community/import" && req.method === "POST") {
    const s = await requireSession(pool, req);
    if (!s.active_org_id) bad("No active organization");
    return ok(await seedCommunityFixesForOrg(pool, s.active_org_id, s.user_id));
  }

  if (pathname === "/api/v1/auth/active-org" && req.method === "POST") {
    const s = await requireSession(pool, req), input = await readBody(req);
    if (typeof input.orgId !== "string") bad("orgId is required");
    await membership(pool, s.user_id, input.orgId);
    await pool.query("UPDATE catizen.user_sessions SET active_org_id=$1 WHERE token_hash=$2", [input.orgId, sessionHash(String(req.headers["x-catizen-session"]))]);
    return ok({ activeOrgId: input.orgId });
  }

  if (pathname === "/api/v1/tokens" && req.method === "GET") {
    const s = await requireSession(pool, req), orgId = searchParams.get("orgId") || s.active_org_id; if (!orgId) bad("No active organization"); await membership(pool, s.user_id, orgId);
    const { rows } = await pool.query(`SELECT id,label,token_prefix AS "tokenPrefix",scopes,created_at AS "createdAt",last_used_at AS "lastUsedAt",revoked_at AS "revokedAt" FROM catizen.api_tokens WHERE org_id=$1 ORDER BY created_at DESC`, [orgId]); return ok({ orgId, items: rows });
  }

  if (pathname === "/api/v1/tokens" && req.method === "POST") {
    const s = await requireSession(pool, req), input = await readBody(req), label = input.label; if (typeof label !== "string" || label.length < 1 || label.length > 120) bad("Label must contain 1 to 120 characters");
    const orgId = typeof input.orgId === "string" ? input.orgId : s.active_org_id; if (!orgId) bad("No active organization"); await membership(pool, s.user_id, orgId);
    const scopes = input.scopes === undefined ? defaultScopes : input.scopes; if (!Array.isArray(scopes) || !scopes.length || scopes.some((scope) => typeof scope !== "string" || !scopesAllowed.includes(scope))) bad("Token scopes are invalid");
    const raw = `imn_${randomBytes(24).toString("base64url")}`, prefix = raw.slice(0, 12);
    const { rows: [item] } = await pool.query(`INSERT INTO catizen.api_tokens(token_hash,user_id,org_id,scopes,label,token_prefix) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,label,token_prefix AS "tokenPrefix",scopes,created_at AS "createdAt",last_used_at AS "lastUsedAt",revoked_at AS "revokedAt"`, [sessionHash(raw), s.user_id, orgId, scopes, label, prefix]); return ok({ token: raw, item }, 201);
  }

  if (revokePath && (req.method === "POST" || req.method === "DELETE")) {
    const s = await requireSession(pool, req), id = revokePath[1]!; const { rows: [token] } = await pool.query("SELECT id,user_id,org_id FROM catizen.api_tokens WHERE id=$1", [id]); if (!token) throw new AuthError(404, "NOT_FOUND", "API token was not found");
    const role = await membership(pool, s.user_id, token.org_id).catch((e) => { if (e instanceof AuthError) return null; throw e; }); if (token.user_id !== s.user_id && role !== "admin") throw new AuthError(403, "TOKEN_FORBIDDEN", "You cannot revoke this token");
    const { rows: [revoked] } = await pool.query("UPDATE catizen.api_tokens SET revoked_at=coalesce(revoked_at,now()) WHERE id=$1 RETURNING id,revoked_at AS \"revokedAt\"", [id]); return ok(revoked);
  }

  if (paths.includes(pathname)) throw new AuthError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
  return null;
}
