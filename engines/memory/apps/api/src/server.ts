import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import pg from "pg";
import { canonicalJson, digestJson, parseManifest } from "@catizen/protocol";
import { RegistryInputError, registryQueries } from "./registry.ts";
import { FixSyncError, appendFixEvent, parseFixEvent, readFixFeed, readTransferReports, recordTransferReport } from "./fix-sync.ts";
import { parseImmunityPush, pullExploration, pullImmunity, pushExploration, pushImmunity } from "./immunity-sync.ts";
import { AuthError, handleAuthRoute, revokeSelfToken, whoamiPayload } from "./auth.ts";
import { listAllCommunityFixes, publishCommunityFix } from "./community.ts";
import { handleSieProxy, probeSieProxy } from "./sie-proxy.ts";
import { dbLatency, metrics, normalizeRoute, recordRequest } from "./telemetry.ts";

const database = process.env.CATIZEN_DATABASE_URL || process.env.DATABASE_URL;
if (!database) throw new Error("Set CATIZEN_DATABASE_URL or DATABASE_URL to the registry database connection URL");
const port = Number(process.env.CATIZEN_API_PORT ?? process.env.PORT ?? 4100);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("Invalid API port");
// Write routes are opt-in. A read-only deployment (for example the public registry view) needs no signing key.
const writesEnabled = process.env.CATIZEN_API_WRITES === "1";
// Fix sync is independent of registry publication: it needs no signing key and ignores CATIZEN_API_WRITES.
const fixSyncEnabled = process.env.CATIZEN_FIX_SYNC === "1";
const signingPath = process.env.CATIZEN_REGISTRY_SIGNING_KEY_FILE;
const signingPem = process.env.CATIZEN_REGISTRY_SIGNING_KEY_PEM;
function loadPrivateKey() {
  if (signingPem) {
    const normalized = signingPem.includes("-----BEGIN") ? signingPem.replace(/\\n/g, "\n") : Buffer.from(signingPem, "base64").toString("utf8");
    return createPrivateKey(normalized);
  }
  if (signingPath) return createPrivateKey(readFileSync(signingPath));
  throw new Error("CATIZEN_API_WRITES=1 requires CATIZEN_REGISTRY_SIGNING_KEY_FILE or CATIZEN_REGISTRY_SIGNING_KEY_PEM");
}
const privateKey = writesEnabled ? loadPrivateKey() : undefined!;
if (writesEnabled && privateKey.asymmetricKeyType !== "ed25519") throw new Error("Registry signing key must be Ed25519");
const keyId = writesEnabled
  ? digestJson(createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString())
  : "";
const dbUrl = new URL(database);
const localDb = ["localhost", "127.0.0.1", "postgres"].includes(dbUrl.hostname);
const ssl = (process.env.PGSSLMODE === "require" || dbUrl.searchParams.get("sslmode") === "require" || process.env.RENDER === "true") && !localDb ? { rejectUnauthorized: false } : undefined;
const pool = new pg.Pool({ connectionString: database, ...(ssl ? { ssl } : {}), max: 8, connectionTimeoutMillis: 2500, statement_timeout: 2500 });
pool.on("error", () => console.error("An idle registry database connection failed"));
const registry = registryQueries(pool);

type Actor = { userId: string; orgId: string; scopes: string[] };
type Reply = { status: number; body: unknown };
class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

function reply(response: ServerResponse, status: number, body: unknown) {
  if (!response.hasHeader("cache-control")) response.setHeader("cache-control", "no-cache");
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff" }).end(JSON.stringify(body));
}
function matchesEtag(header: string | string[] | undefined, etag: string) {
  return (Array.isArray(header) ? header.join(",") : header ?? "").split(",").some((value) => value.trim() === "*" || value.trim() === etag || value.trim() === `W/${etag}`);
}
function fail(status: number, code: string, message: string): never { throw new HttpError(status, code, message); }
function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail(422, "INVALID_INPUT", "Expected a JSON object");
  return input as Record<string, unknown>;
}
async function jsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  // Decode after joining bytes: chunk-by-chunk string concatenation can split multibyte UTF-8 characters.
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > 1024 * 1024) fail(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB");
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  try { return object(JSON.parse(raw)); }
  catch (error) { if (error instanceof HttpError) throw error; fail(400, "INVALID_JSON", "Request body must be valid JSON"); }
}
function digestToken(token: string) { return createHash("sha256").update(token).digest(); }
async function authenticate(request: IncomingMessage, scope: string | string[]): Promise<Actor> {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !/^Bearer [^\s]{16,512}$/.test(header)) fail(401, "UNAUTHORIZED", "A valid bearer token is required");
  const candidate = digestToken(header.slice(7));
  let rows;
  try {
    ({ rows } = await pool.query("SELECT user_id, org_id, scopes, token_hash FROM catizen.api_tokens WHERE revoked_at IS NULL"));
  } catch (error) {
    // Older registry test databases predate migration 007 and do not have token revocation columns.
    if ((error as { code?: string }).code !== "42703") throw error;
    ({ rows } = await pool.query("SELECT user_id, org_id, scopes, token_hash FROM catizen.api_tokens"));
  }
  let match: (typeof rows)[number] | undefined;
  for (const row of rows) if (timingSafeEqual(candidate, row.token_hash)) match = row;
  if (!match) fail(401, "UNAUTHORIZED", "A valid bearer token is required");
  if (!(Array.isArray(scope) ? scope.some((item) => match!.scopes.includes(item)) : match.scopes.includes(scope))) fail(403, "FORBIDDEN", "The token does not grant this operation");
  await pool.query("UPDATE catizen.api_tokens SET last_used_at=now() WHERE token_hash=$1", [candidate]).catch(() => undefined);
  return { userId: match.user_id, orgId: match.org_id, scopes: match.scopes };
}
function uuid(value: unknown): value is string { return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
function idempotencyKey(request: IncomingMessage) {
  const key = request.headers["idempotency-key"];
  if (typeof key !== "string" || key.length < 1 || key.length > 128) fail(400, "IDEMPOTENCY_KEY_REQUIRED", "Every POST requires an Idempotency-Key of 1 to 128 characters");
  return key;
}
async function postWithIdempotency(actor: Actor, key: string, requestDigest: string, run: (client: pg.PoolClient) => Promise<Reply>): Promise<Reply> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${actor.userId}:${key}`]);
    const { rows: [stored] } = await client.query("SELECT request_digest, response_status, response_body FROM catizen.api_idempotency WHERE actor_id=$1 AND idempotency_key=$2", [actor.userId, key]);
    if (stored) {
      await client.query("COMMIT");
      if (stored.request_digest !== requestDigest) return { status: 409, body: { code: "IDEMPOTENCY_CONFLICT", message: "This key was already used with a different request" } };
      return { status: stored.response_status, body: stored.response_body };
    }
    await client.query("SAVEPOINT api_operation");
    let result: Reply;
    try {
      result = await run(client);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      await client.query("ROLLBACK TO SAVEPOINT api_operation");
      result = { status: error.status, body: { code: error.code, message: error.message } };
    }
    await client.query("INSERT INTO catizen.api_idempotency(actor_id,idempotency_key,request_digest,response_status,response_body) VALUES($1,$2,$3,$4,$5::jsonb)", [actor.userId, key, requestDigest, result.status, JSON.stringify(result.body)]);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
const ok = (body: unknown, status = 200): Reply => ({ status, body });

async function writeRoute(pathname: string, body: Record<string, unknown>, actor: Actor, client: pg.PoolClient, ifMatch?: string, key = ""): Promise<Reply> {
  if (pathname === "/api/v1/versions") {
    let manifest;
    try { manifest = parseManifest(body.manifest); }
    catch { return ok({ code: "INVALID_MANIFEST", message: "Manifest validation failed" }, 422); }
    const digest = digestJson(manifest);
    const canonical = canonicalJson(manifest);
    const existing = await client.query(`SELECT v.digest,p.state FROM catizen.vaccine_versions v
      JOIN catizen.publications p USING(digest) JOIN catizen.vaccines z ON z.id=v.vaccine_id
      WHERE v.digest=$1 AND z.org_id=$2`, [digest, actor.orgId]);
    if (existing.rowCount) return ok({ digest, state: existing.rows[0].state }, 200);
    await client.query("INSERT INTO catizen.vaccines(id,org_id,owner_id) VALUES($1,$2,$3) ON CONFLICT (id) DO NOTHING", [manifest.id, actor.orgId, actor.userId]);
    const { rows: [vaccine] } = await client.query("SELECT org_id FROM catizen.vaccines WHERE id=$1", [manifest.id]);
    if (vaccine?.org_id !== actor.orgId) fail(409, "VERSION_CONFLICT", "The vaccine identifier is unavailable");
    const inserted = await client.query(`INSERT INTO catizen.vaccine_versions(digest,vaccine_id,semver,manifest,canonical_manifest,parent_digest)
      VALUES($1,$2,$3,$4::jsonb,$5,$6) ON CONFLICT (vaccine_id,semver) DO NOTHING`, [digest, manifest.id, manifest.version, canonical, canonical, manifest.parent_digest ?? null]);
    if (!inserted.rowCount) {
      const { rows: [version] } = await client.query("SELECT state FROM catizen.publications WHERE digest=$1", [digest]);
      if (version) return ok({ digest, state: version.state });
      fail(409, "VERSION_CONFLICT", "This vaccine version already has a different manifest");
    }
    await client.query("INSERT INTO catizen.publications(digest,state) VALUES($1,'draft')", [digest]);
    return ok({ digest, state: "draft" }, 201);
  }
  if (pathname === "/api/v1/approvals") {
    const { actorId, action, target, expiresAt } = body;
    if (!uuid(actorId) || typeof action !== "string" || !["publish", "revoke", "repair_pr", "resume_job"].includes(action) || typeof target !== "string" || !/^sha256:[a-f0-9]{64}$/.test(target) || typeof expiresAt !== "string") fail(422, "INVALID_INPUT", "Approval fields are invalid");
    if (action === "publish" && actorId === actor.userId) fail(403, "SEPARATION_OF_DUTIES", "A publisher cannot approve their own publication");
    const expiry = Date.parse(expiresAt);
    if (!Number.isFinite(expiry) || expiry <= Date.now() || expiry > Date.now() + 7 * 86400_000) fail(422, "INVALID_EXPIRY", "Approval expiry must be within the next seven days");
    const { rows: [approval] } = await client.query(`INSERT INTO catizen.approvals(org_id,actor_id,approved_by,action,digest,expires_at)
      SELECT $1,$2,$3,$4,$5,$6 WHERE EXISTS(SELECT 1 FROM catizen.memberships WHERE org_id=$1 AND user_id=$2)
      AND EXISTS(SELECT 1 FROM catizen.memberships WHERE org_id=$1 AND user_id=$3 AND role IN ('admin','reviewer'))
      RETURNING id,expires_at`, [actor.orgId, actorId, actor.userId, action === "publish" ? "published" : action === "revoke" ? "revoked" : action, target, new Date(expiry)]);
    if (!approval) fail(422, "INVALID_ACTOR", "Approval actor is not a member of this organization");
    return ok({ id: approval.id, expiresAt: approval.expires_at }, 201);
  }
  const transition = /^\/api\/v1\/versions\/([^/]+)\/transitions$/.exec(pathname);
  if (transition?.[1]) {
    const digest = decodeURIComponent(transition[1]);
    if (!/^sha256:[a-f0-9]{64}$/.test(digest)) fail(422, "INVALID_DIGEST", "Version digest is invalid");
    if (body.to !== "pending_review" && body.to !== "published" && body.to !== "superseded" && body.to !== "revoked") fail(422, "INVALID_STATE", "Registry state is invalid");
    if (typeof body.reason !== "string" || body.reason.length < 1 || body.reason.length > 1000) fail(422, "INVALID_REASON", "Transition reason must contain 1 to 1000 characters");
    const match = ifMatch;
    if (match !== `"${digest}"` && match !== digest) fail(412, "PRECONDITION_FAILED", "If-Match must contain this version digest ETag");
    const { rows: [current] } = await client.query(`SELECT p.state FROM catizen.publications p JOIN catizen.vaccine_versions v USING(digest) JOIN catizen.vaccines z ON z.id=v.vaccine_id WHERE p.digest=$1 AND z.org_id=$2 FOR UPDATE OF p`, [digest, actor.orgId]);
    if (!current) fail(404, "NOT_FOUND", "Version was not found in this organization");
    if (body.to === "pending_review") {
      if (current.state !== "draft") fail(409, "INVALID_TRANSITION", "Only drafts can enter review");
      await client.query("UPDATE catizen.publications SET state='pending_review' WHERE digest=$1", [digest]);
      await client.query("INSERT INTO catizen.audit(org_id,actor_id,action,digest) VALUES($1,$2,$3,$4)", [actor.orgId, actor.userId, `transition_reason:${body.reason}`, digest]);
      return ok({ digest, state: "pending_review" });
    }
    if (typeof body.approvalId !== "string" || !uuid(body.approvalId)) fail(422, "INVALID_APPROVAL", "A valid approvalId is required");
    const state = body.to as "published" | "superseded" | "revoked";
    const changes = await client.query("SELECT last_sequence+1 AS sequence FROM catizen.registry_cursor WHERE singleton=true FOR UPDATE");
    const sequence = String(changes.rows[0].sequence);
    const signature = sign(null, Buffer.from(canonicalJson({ sequence, digest, state })), privateKey).toString("base64url");
    await client.query("SAVEPOINT registry_transition");
    try {
      await client.query("SELECT catizen.transition_registry($1,$2,$3,$4,$5,$6)", [digest, state, actor.userId, body.approvalId, signature, keyId]);
      await client.query("INSERT INTO catizen.audit(org_id,actor_id,action,digest) VALUES($1,$2,$3,$4)", [actor.orgId, actor.userId, `transition_reason:${body.reason}`, digest]);
      await client.query("RELEASE SAVEPOINT registry_transition");
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT registry_transition");
      const code = (error as { code?: string }).code;
      if (code === "55000" && state === "published") {
        await client.query("INSERT INTO catizen.audit(org_id,actor_id,action,digest) VALUES($1,$2,'publication_denied_l2:qualification_missing',$3)", [actor.orgId, actor.userId, digest]);
        return ok({ code: "L2_REQUIRED", message: "Publication requires a qualifying Level 2 or higher record" }, 422);
      }
      if (code === "42501") fail(403, "APPROVAL_REQUIRED", "Approval is missing, expired, used, or bound to another artifact");
      if (code === "55000") fail(409, "INVALID_TRANSITION", "The requested registry transition is not allowed");
      throw error;
    }
    return ok({ digest, state, sequence, signature, keyId });
  }
  if (pathname === "/api/v1/jobs") {
    if (body.kind !== "check" || !body.payload || typeof body.payload !== "object" || Array.isArray(body.payload)) fail(422, "INVALID_JOB", "A check job with an object payload is required");
    const payload = body.payload;
    const hash = digestJson(payload);
    const { rows: [job] } = await client.query(`INSERT INTO catizen.jobs(org_id,actor_id,kind,request_hash,idempotency_key,input)
      VALUES($1,$2,'check',$3,$4,$5::jsonb) RETURNING id,kind,state,created_at`, [actor.orgId, actor.userId, hash, key, JSON.stringify(payload)]);
    return ok(job, 201);
  }
  const cancel = /^\/api\/v1\/jobs\/([^/]+)\/cancel$/.exec(pathname);
  if (cancel?.[1] && uuid(cancel[1])) {
    const { rows: [result] } = await client.query("SELECT catizen.cancel_job($1,$2,$3) AS cancelled", [actor.orgId, cancel[1], actor.userId]);
    if (!result.cancelled) fail(404, "NOT_FOUND", "Cancellable job was not found");
    return ok({ id: cancel[1], state: "cancelled" });
  }
  fail(404, "NOT_FOUND", "Unknown endpoint");
}
async function scopedGet(pathname: string, params: URLSearchParams, actor: Actor) {
  if (pathname === "/api/v1/jobs") {
    const cursor = params.get("cursor");
    if (cursor && !uuid(cursor)) fail(422, "INVALID_CURSOR", "Job cursor must be a UUID");
    const { rows } = await pool.query(`SELECT id,kind,state,created_at AS "createdAt" FROM catizen.jobs
      WHERE org_id=$1 AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT 51`, [actor.orgId, cursor]);
    const items = rows.slice(0,50);
    return { items, nextCursor: rows.length > items.length ? items.at(-1)?.id : null };
  }
  const job = /^\/api\/v1\/jobs\/([^/]+)$/.exec(pathname);
  if (job?.[1] && uuid(job[1])) {
    const { rows: [row] } = await pool.query("SELECT id,kind,state,input,result,attempt,max_attempts AS \"maxAttempts\",created_at AS \"createdAt\" FROM catizen.jobs WHERE org_id=$1 AND id=$2", [actor.orgId, job[1]]);
    if (!row) fail(404, "NOT_FOUND", "Job was not found");
    return row;
  }
  const events = /^\/api\/v1\/jobs\/([^/]+)\/events$/.exec(pathname);
  if (events?.[1] && uuid(events[1])) {
    const { rows: [jobRow] } = await pool.query("SELECT id,state,created_at FROM catizen.jobs WHERE org_id=$1 AND id=$2", [actor.orgId, events[1]]);
    if (!jobRow) fail(404, "NOT_FOUND", "Job was not found");
    const { rows } = await pool.query(`SELECT action,created_at AS "createdAt" FROM catizen.audit
      WHERE org_id=$1 AND digest=(SELECT request_hash FROM catizen.jobs WHERE id=$2)
      ORDER BY id LIMIT 100`, [actor.orgId, events[1]]);
    return { jobId: jobRow.id, events: [{ state: jobRow.state, createdAt: jobRow.created_at }, ...rows] };
  }
  if (pathname === "/api/v1/repositories") {
    const { rows } = await pool.query("SELECT id,repo_ref AS \"repoRef\" FROM catizen.repositories WHERE org_id=$1 ORDER BY repo_ref", [actor.orgId]);
    return { items: rows };
  }
  const repository = /^\/api\/v1\/repositories\/([^/]+)$/.exec(pathname);
  if (repository?.[1] && uuid(repository[1])) {
    const { rows: [repo] } = await pool.query(`SELECT r.id,r.repo_ref AS "repoRef",
      (SELECT jsonb_build_object('id',s.id,'commitSha',s.commit_sha,'lockDigest',s.lock_digest,'indexStatus',s.index_status)
       FROM catizen.snapshots s WHERE s.repo_id=r.id ORDER BY s.created_at DESC,s.id DESC LIMIT 1) AS "latestSnapshot",
      coalesce((SELECT jsonb_agg(jsonb_build_object('digest',sub.digest,'enforced',sub.enforced,'state',p.state) ORDER BY sub.digest)
       FROM catizen.subscriptions sub LEFT JOIN catizen.publications p USING(digest) WHERE sub.repo_id=r.id),'[]'::jsonb) AS subscriptions,
      coalesce((SELECT jsonb_agg(found) FROM (
        SELECT f.id,f.oracle_id AS "oracleId",f.run_id AS "runId",f.target_sha AS "targetSha"
        FROM catizen.findings f JOIN catizen.runs run ON run.id=f.run_id AND run.org_id=f.org_id
        JOIN catizen.snapshots s ON s.id=run.snapshot_id AND s.org_id=run.org_id
        WHERE s.repo_id=r.id AND f.org_id=r.org_id ORDER BY s.created_at DESC,f.id LIMIT 20
       ) found),'[]'::jsonb) AS findings
      FROM catizen.repositories r WHERE r.org_id=$1 AND r.id=$2`, [actor.orgId, repository[1]]);
    if (!repo) fail(404, "NOT_FOUND", "Repository was not found");
    return repo;
  }
  const run = /^\/api\/v1\/runs\/([^/]+)$/.exec(pathname);
  if (run?.[1] && uuid(run[1])) {
    const { rows: [row] } = await pool.query("SELECT id,job_id AS \"jobId\",manifest_digest AS \"manifestDigest\",outcome,bundle_digest AS \"bundleDigest\" FROM catizen.runs WHERE org_id=$1 AND id=$2", [actor.orgId, run[1]]);
    if (!row) fail(404, "NOT_FOUND", "Run was not found");
    return row;
  }
  const patch = /^\/api\/v1\/patches\/([^/]+)$/.exec(pathname);
  if (patch?.[1] && uuid(patch[1])) {
    const digest = params.get("digest");
    if (digest !== null && !/^sha256:[a-f0-9]{64}$/.test(digest)) fail(422, "INVALID_DIGEST", "Patch digest is invalid");
    const { rows } = await pool.query(`SELECT p.finding_id AS "findingId",p.diff_digest AS "diffDigest",p.verification_state AS "verificationState",
      p.diff,p.verification,f.oracle_id AS "oracleId",f.target_sha AS "targetSha",
      EXISTS(SELECT 1 FROM catizen.approvals a WHERE a.org_id=p.org_id AND a.digest=p.diff_digest
        AND a.action='repair_pr' AND (a.used_at IS NOT NULL OR a.expires_at > statement_timestamp())) AS "approved"
      FROM catizen.patches p JOIN catizen.findings f ON f.org_id=p.org_id AND f.id=p.finding_id
      WHERE p.org_id=$1 AND p.finding_id=$2 AND ($3::text IS NULL OR p.diff_digest=$3) LIMIT 2`, [actor.orgId, patch[1], digest]);
    if (!rows.length) fail(404, "NOT_FOUND", "Patch was not found");
    if (rows.length > 1) fail(409, "PATCH_DIGEST_REQUIRED", "Specify the digest of the patch you want to review");
    return rows[0];
  }
  fail(404, "NOT_FOUND", "Unknown endpoint");
}

const server = createServer(async (request, response) => {
  const correlationId = randomUUID();
  const requestStarted = Date.now();
  let route = normalizeRoute(new URL(request.url ?? "/", "http://localhost").pathname);
  response.setHeader("x-request-id", correlationId);
  response.once("finish", () => recordRequest(request, response, Date.now() - requestStarted, route, correlationId));
  try {
    const { pathname, searchParams } = new URL(request.url ?? "/", "http://localhost");
    route = normalizeRoute(pathname);
    if (/^\/api\/v1\/(auth\/|orgs$|tokens(?:\/|$)|sie\/|community\/import$)/.test(pathname) || pathname === "/api/v1/fixes") response.setHeader("cache-control", "no-store");
    if (request.method === "GET") {
      if (pathname === "/metrics") { response.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" }).end(metrics()); return; }
      if (pathname === "/readyz") { const ready = await registry.ready(); const sie = await probeSieProxy(); const ok = ready && sie !== "unavailable"; return reply(response, ok ? 200 : 503, { ready, sieProxy: sie }); }
      if (pathname === "/api/v1/auth/whoami") {
        const actor = await authenticate(request, ["read", "fixes:read"]);
        return reply(response, 200, await whoamiPayload(pool, actor));
      }
      const authResult = await handleAuthRoute(pool, request, pathname, searchParams);
      if (authResult) return reply(response, authResult.status, authResult.body);
      if (pathname.startsWith("/api/v1/sie/")) { const handled = await handleSieProxy(request, response, pathname, authenticate); if (handled) return; }
      if (pathname === "/healthz") { const ready = await registry.ready(); return reply(response, ready ? 200 : 503, { ready }); }
      if (pathname === "/api/v1/vaccines") return reply(response, 200, await registry.explore(searchParams));
      if (pathname === "/api/v1/community/fixes") {
        response.setHeader("cache-control", "public, max-age=30");
        const started = performance.now();
        const body = await listAllCommunityFixes(pool, searchParams);
        const dbMs = performance.now() - started;
        dbLatency(pathname, dbMs);
        const etag = `"${digestJson(body)}"`;
        const unchanged = matchesEtag(request.headers["if-none-match"], etag);
        response.setHeader("etag", etag);
        response.setHeader("server-timing", `auth;dur=0, db;dur=${dbMs.toFixed(1)}, sie;dur=0, cache;desc=${unchanged ? "hit" : "miss"}, total;dur=${(performance.now() - started).toFixed(1)}`);
        if (unchanged) return response.writeHead(304).end();
        return reply(response, 200, body);
      }
      if (pathname === "/api/v1/changes") return reply(response, 200, await registry.changes(searchParams));
      if (pathname === "/api/v1/fixes") {
        if (!fixSyncEnabled) return reply(response, 503, { code: "FIX_SYNC_DISABLED", message: "This API instance does not serve fix sync" });
        const totalStartedAt = performance.now();
        const authStartedAt = performance.now();
        const actor = await authenticate(request, "fixes:read");
        const authMs = performance.now() - authStartedAt;
        const dbStartedAt = performance.now();
        const feed = await readFixFeed(pool, actor.orgId, actor.userId, searchParams.get("since"), { limit: searchParams.get("limit") });
        // Clients that opt in receive transfer-rejection aggregates on the final page, with no extra round trip.
        if (searchParams.get("transfers") === "1" && !feed.hasMore) Object.assign(feed, { transfers: (await readTransferReports(pool, actor.orgId, actor.userId)).items });
        const dbMs = performance.now() - dbStartedAt;
        dbLatency("/api/v1/fixes", dbMs);
        const etag = `"${digestJson(feed)}"`;
        const unchanged = matchesEtag(request.headers["if-none-match"], etag);
        response.setHeader("etag", etag);
        response.setHeader("server-timing", `auth;dur=${authMs.toFixed(1)}, db;dur=${dbMs.toFixed(1)}, sie;dur=0, cache;desc=${unchanged ? "hit" : "miss"}, total;dur=${(performance.now() - totalStartedAt).toFixed(1)}`);
        if (unchanged) return response.writeHead(304, { "cache-control": "no-store" }).end();
        return reply(response, 200, feed);
      }
      if (pathname === "/api/v1/fixes/transfers") {
        if (!fixSyncEnabled) return reply(response, 503, { code: "FIX_SYNC_DISABLED", message: "This API instance does not serve fix sync" });
        const started = performance.now();
        const authStarted = performance.now();
        const actor = await authenticate(request, "fixes:read");
        const authMs = performance.now() - authStarted;
        const dbStarted = performance.now();
        const body = await readTransferReports(pool, actor.orgId, actor.userId);
        const dbMs = performance.now() - dbStarted;
        dbLatency(pathname, dbMs);
        response.setHeader("server-timing", `auth;dur=${authMs.toFixed(1)}, db;dur=${dbMs.toFixed(1)}, sie;dur=0, cache;desc=miss, total;dur=${(performance.now() - started).toFixed(1)}`);
        response.setHeader("cache-control", "no-store");
        return reply(response, 200, body);
      }
      const explorationRead = /^\/api\/v1\/exploration\/([^/]+)$/.exec(pathname);
      if (explorationRead?.[1]) {
        if (!fixSyncEnabled) return reply(response, 503, { code: "FIX_SYNC_DISABLED", message: "This API instance does not serve fix sync" });
        const actor = await authenticate(request, "fixes:read");
        response.setHeader("cache-control", "no-store");
        return reply(response, 200, await pullExploration(pool, actor.orgId, explorationRead[1]));
      }
      const immunityRead = /^\/api\/v1\/immunity\/([^/]+)$/.exec(pathname);
      if (immunityRead?.[1]) {
        if (!fixSyncEnabled) return reply(response, 503, { code: "FIX_SYNC_DISABLED", message: "This API instance does not serve fix sync" });
        const actor = await authenticate(request, "fixes:read");
        response.setHeader("cache-control", "no-store");
        return reply(response, 200, await pullImmunity(pool, actor.orgId, immunityRead[1]));
      }
      const detail = /^\/api\/v1\/versions\/([^/]+)$/.exec(pathname);
      if (detail?.[1]) {
        const version = await registry.version(decodeURIComponent(detail[1]));
        if (!version) return reply(response, 404, { code: "NOT_FOUND", message: "Vaccine version was not found" });
        const etag = `"${version.digest}"`;
        response.setHeader("etag", etag);
        if (version.state === "revoked") return reply(response, 410, version);
        if (request.headers["if-none-match"] === etag) return response.writeHead(304, { "cache-control": "no-cache" }).end();
        return reply(response, 200, version);
      }
      if (/^\/api\/v1\/(jobs|repositories|runs|patches)(\/|$)/.test(pathname)) {
        const actor = await authenticate(request, "read");
        return reply(response, 200, await scopedGet(pathname, searchParams, actor));
      }
      return reply(response, 404, { code: "NOT_FOUND", message: "Unknown endpoint" });
    }
    if (request.method === "POST" && pathname === "/api/v1/auth/token/revoke-self") {
      await authenticate(request, ["read", "fixes:read"]);
      const rawToken = String(request.headers.authorization ?? "").slice(7);
      return reply(response, 200, await revokeSelfToken(pool, rawToken));
    }
    if (request.method === "POST" || request.method === "DELETE") {
      const authResult = await handleAuthRoute(pool, request, pathname, searchParams);
      if (authResult) return reply(response, authResult.status, authResult.body);
      if (pathname.startsWith("/api/v1/sie/")) { const handled = await handleSieProxy(request, response, pathname, authenticate); if (handled) return; }
    }
    if (request.method !== "POST") {
      response.setHeader("allow", pathname.startsWith("/api/v1/tokens/") ? "GET, POST, DELETE" : "GET, POST");
      return reply(response, 405, { code: "METHOD_NOT_ALLOWED", message: "This endpoint accepts GET and POST" });
    }
    if (pathname === "/api/v1/fixes") {
      if (!fixSyncEnabled) return reply(response, 503, { code: "FIX_SYNC_DISABLED", message: "This API instance does not serve fix sync" });
      const totalStartedAt = performance.now();
      const authStartedAt = performance.now();
      const actor = await authenticate(request, "fixes:write");
      const authMs = performance.now() - authStartedAt;
      const event = parseFixEvent(await jsonBody(request));
      const dbStartedAt = performance.now();
      const result = await appendFixEvent(pool, actor.orgId, actor.userId, event);
      if (!result.duplicate && event.type === "save") {
        await publishCommunityFix(pool, actor.orgId, event).catch(() => false);
      }
      const dbMs = performance.now() - dbStartedAt;
      dbLatency("/api/v1/fixes", dbMs);
      response.setHeader("server-timing", `auth;dur=${authMs.toFixed(1)}, db;dur=${dbMs.toFixed(1)}, sie;dur=0, cache;desc=miss, total;dur=${(performance.now() - totalStartedAt).toFixed(1)}`);
      return reply(response, result.duplicate ? 200 : 201, { eventId: event.eventId, sequence: result.sequence, duplicate: result.duplicate });
    }
    if (pathname === "/api/v1/fixes/transfers") {
      if (!fixSyncEnabled) return reply(response, 503, { code: "FIX_SYNC_DISABLED", message: "This API instance does not serve fix sync" });
      const started = performance.now();
      const authStarted = performance.now();
      const actor = await authenticate(request, "fixes:write");
      const authMs = performance.now() - authStarted;
      const body = await jsonBody(request);
      const dbStarted = performance.now();
      const recorded = await recordTransferReport(pool, actor.orgId, actor.userId, body);
      const dbMs = performance.now() - dbStarted;
      dbLatency(pathname, dbMs);
      response.setHeader("server-timing", `auth;dur=${authMs.toFixed(1)}, db;dur=${dbMs.toFixed(1)}, sie;dur=0, cache;desc=miss, total;dur=${(performance.now() - started).toFixed(1)}`);
      response.setHeader("cache-control", "no-store");
      return reply(response, recorded.duplicate ? 200 : 201, recorded);
    }
    const explorationWrite = /^\/api\/v1\/exploration\/([^/]+)$/.exec(pathname);
    if (explorationWrite?.[1]) {
      if (!fixSyncEnabled) return reply(response, 503, { code: "FIX_SYNC_DISABLED", message: "This API instance does not serve fix sync" });
      const actor = await authenticate(request, "fixes:write");
      const pushed = await pushExploration(pool, actor.orgId, actor.userId, explorationWrite[1], await jsonBody(request));
      response.setHeader("cache-control", "no-store");
      return reply(response, 200, pushed);
    }
    const immunityWrite = /^\/api\/v1\/immunity\/([^/]+)$/.exec(pathname);
    if (immunityWrite?.[1]) {
      if (!fixSyncEnabled) return reply(response, 503, { code: "FIX_SYNC_DISABLED", message: "This API instance does not serve fix sync" });
      const actor = await authenticate(request, "fixes:write");
      const entries = parseImmunityPush(await jsonBody(request));
      response.setHeader("cache-control", "no-store");
      return reply(response, 200, await pushImmunity(pool, actor.orgId, actor.userId, immunityWrite[1], entries));
    }
    if (!writesEnabled) return reply(response, 503, { code: "WRITES_DISABLED", message: "This API instance serves read-only routes" });
    const scope = pathname === "/api/v1/approvals" ? "registry:approve" : pathname === "/api/v1/jobs" || /\/jobs\/[0-9a-f-]+\/cancel$/.test(pathname) ? "jobs:write" : "registry:write";
    const actor = await authenticate(request, scope);
    const key = idempotencyKey(request);
    const body = await jsonBody(request);
    const ifMatch = request.headers["if-match"];
    const requestDigest = digestJson({ orgId: actor.orgId, pathname, ifMatch: ifMatch ?? null, body });
    const result = await postWithIdempotency(actor, key, requestDigest, (client) => writeRoute(pathname, body, actor, client, ifMatch, key));
    return reply(response, result.status, result.body);
  } catch (cause) {
    if (/^\/api\/v1\/(?:sie\/|fixes(?:\/|$)|community\/)/.test(route) && !response.hasHeader("server-timing")) {
      response.setHeader("server-timing", `auth;dur=0, db;dur=0, sie;dur=0, cache;desc=bypass, total;dur=${(Date.now() - requestStarted).toFixed(1)}`);
      if (route.startsWith("/api/v1/sie/")) response.setHeader("x-catizen-cache", "BYPASS");
    }
    if (cause instanceof HttpError || cause instanceof FixSyncError || cause instanceof AuthError) return reply(response, cause.status, { code: cause.code, message: cause.message });
    if (cause instanceof RegistryInputError || cause instanceof URIError) return reply(response, 422, { code: "INVALID_INPUT", message: "The registry request contains an invalid parameter" });
    const code = (cause as { code?: string })?.code;
    if (code === "23505") {
      const constraint = (cause as { constraint?: string })?.constraint;
      if (constraint === "user_credentials_email_key" || constraint === "users_subject_key") return reply(response, 409, { code: "EMAIL_EXISTS", message: "An account with this email already exists" });
      if (constraint === "organizations_slug_key") return reply(response, 409, { code: "ORG_SLUG_TAKEN", message: "This organization slug is already taken" });
      return reply(response, 409, { code: "CONFLICT", message: "The request conflicts with existing data" });
    }
    console.error(`API request failed (${correlationId})`);
    return reply(response, 503, { code: "API_UNAVAILABLE", message: "The API is temporarily unavailable" });
  }
});
server.requestTimeout = 30_000;
server.listen(port, process.env.CATIZEN_API_HOST ?? "127.0.0.1", () => console.log(`Catizen API listening on port ${port}`));
process.once("SIGTERM", () => server.close(() => void pool.end()));
