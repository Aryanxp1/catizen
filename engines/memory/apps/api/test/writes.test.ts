import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import pg from "pg";
import { digestJson, parseManifest } from "@catizen/protocol";
import { syncRegistry } from "../../../packages/engine/src/registry-sync.ts";

test("write, control, job and signature routes use real disposable Postgres", { timeout: 120_000 }, async () => {
  const image = "pgvector/pgvector@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd";
  const name = `catizen-api-test-${randomBytes(5).toString("hex")}`;
  const temp = await mkdtemp(join(tmpdir(), "catizen-api-"));
  const container = spawn("docker", ["run", "--rm", "-d", "--network", "bridge", "-p", "127.0.0.1::5432", "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "--name", name, image], { stdio: "ignore" });
  await new Promise<void>((resolve, reject) => { container.once("error", reject); container.once("close", (code) => code === 0 ? resolve() : reject(new Error(`docker run exited ${code}`))); });
  let server: ReturnType<typeof spawn> | undefined;
  let serverError = "";
  let db: pg.Client | undefined;
  let base = "";
  let phase = "container startup";
  const responses: string[] = [];
  const tokens = { writer: randomBytes(32).toString("hex"), reviewer: randomBytes(32).toString("hex"), readOnly: randomBytes(32).toString("hex") };
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  async function request(path: string, token?: string, body?: unknown, key?: string | null, headers: Record<string, string> = {}) {
    const response = await fetch(base + path, { method: body === undefined ? "GET" : "POST", headers: {
      ...(token ? auth(token) : {}), ...(body === undefined ? {} : { "content-type": "application/json", ...(key === null ? {} : { "idempotency-key": key ?? "missing-key" }) }), ...headers,
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const raw = response.status === 304 ? "" : await response.text();
    responses.push(raw);
    return { status: response.status, headers: response.headers, body: raw ? JSON.parse(raw) as Record<string, any> : {} };
  }
  try {
    let mappedPort = "";
    for (let attempt = 0; attempt < 80 && !mappedPort; attempt++) {
      try { mappedPort = execFileSync("docker", ["port", name, "5432/tcp"], { encoding: "utf8" }).trim().split(":").at(-1) ?? ""; }
      catch { await delay(250); }
      if (mappedPort) {
        try {
          const logs = execFileSync("docker", ["logs", name], { encoding: "utf8" });
          if (!logs.includes("PostgreSQL init process complete; ready for start up.") || !logs.includes("database system is ready to accept connections")) mappedPort = "";
        } catch { mappedPort = ""; }
        if (!mappedPort) await delay(250);
      }
    }
    assert.ok(mappedPort, "throwaway postgres became ready on a loopback published port");
    const connectionString = `postgres://postgres@127.0.0.1:${mappedPort}/postgres`;
    phase = "database connection";
    let connected = false;
    for (let attempt = 0; attempt < 80 && !connected; attempt++) {
      db = new pg.Client({ connectionString });
      try { await db.connect(); await db.query("SELECT 1"); connected = true; }
      catch { await db.end().catch(() => undefined); db = undefined; await delay(100); }
    }
    assert.ok(connected, "Postgres accepts a stable TCP connection");
    const connectedDb = db;
    assert.ok(connectedDb);
    phase = "migrations";
    for (const file of ["001_initial.sql", "002_public_registry.sql", "004_api.sql", "005_review_evidence.sql"]) {
      await connectedDb.query(await readFile(new URL(`../../../infra/db/${file}`, import.meta.url), "utf8"));
    }
    const [{ id: org }] = (await connectedDb.query("INSERT INTO catizen.organizations(slug) VALUES($1) RETURNING id", [`api-${name}`])).rows;
    phase = "fixtures";
    const [{ id: actor }, { id: reviewer }, { id: outsider }] = (await connectedDb.query(
      "INSERT INTO catizen.users(subject) VALUES($1),($2),($3) RETURNING id", [`writer-${name}`, `reviewer-${name}`, `outsider-${name}`],
    )).rows;
    await connectedDb.query("INSERT INTO catizen.memberships(org_id,user_id,role) VALUES($1,$2,'member'),($1,$3,'reviewer'),($1,$4,'member')", [org, actor, reviewer, outsider]);
    for (const [token, userId, scopes] of [
      [tokens.writer, actor, ["registry:write", "jobs:write", "read"]],
      [tokens.reviewer, reviewer, ["registry:approve", "read"]],
      [tokens.readOnly, outsider, ["read"]],
    ] as const) {
      await connectedDb.query("INSERT INTO catizen.api_tokens(token_hash,user_id,org_id,scopes) VALUES($1,$2,$3,$4)", [createHash("sha256").update(token).digest(), userId, org, scopes]);
    }
    const { privateKey } = generateKeyPairSync("ed25519");
    const keyPath = join(temp, "signing.pem");
    await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const apiPort = (listener.address() as { port: number }).port;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    base = `http://127.0.0.1:${apiPort}`;
    server = spawn(process.execPath, [fileURLToPath(new URL("../src/server.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      env: { ...process.env, CATIZEN_DATABASE_URL: connectionString, CATIZEN_API_HOST: "127.0.0.1", CATIZEN_API_PORT: String(apiPort), CATIZEN_API_WRITES: "1", CATIZEN_REGISTRY_SIGNING_KEY_FILE: keyPath },
      stdio: ["ignore", "ignore", "pipe"],
    });
    server.stderr?.on("data", (chunk: Buffer) => { serverError += chunk.toString(); });
    let ready = false;
    for (let attempt = 0; attempt < 80 && !ready; attempt++) {
      try { ready = (await fetch(base + "/healthz")).status === 200; } catch { await delay(100); }
    }
    assert.ok(ready, `API started with the generated Ed25519 key: ${serverError}`);
    phase = "authorization and idempotency";

    const unauthorized = await request("/api/v1/versions", undefined, { manifest: {} }, "auth-unauth");
    assert.equal(unauthorized.status, 401);
    assert.equal((await request("/api/v1/versions", "invalid-token-value-000000", { manifest: {} }, "auth-invalid")).status, 401);
    const forbidden = await request("/api/v1/versions", tokens.readOnly, { manifest: {} }, "auth-forbidden");
    assert.equal(forbidden.status, 403);
    const fixture = JSON.parse(await readFile(new URL("../../../fixtures/cases/p-queue-241-queued-abort/vaccine.json", import.meta.url), "utf8"));
    const manifest = parseManifest(fixture);
    const digest = digestJson(manifest);
    const submitBody = { manifest };
    const submitted = await request("/api/v1/versions", tokens.writer, submitBody, "submit-1");
    assert.equal(submitted.status, 201);
    assert.equal(submitted.body.digest, digest);
    const replay = await request("/api/v1/versions", tokens.writer, submitBody, "submit-1");
    assert.deepEqual(replay.body, submitted.body);
    const existingDraft = await request("/api/v1/versions", tokens.writer, submitBody, "submit-same-digest");
    assert.equal(existingDraft.status, 200);
    assert.equal(existingDraft.body.state, "draft");
    const conflict = await request("/api/v1/versions", tokens.writer, { manifest, extra: true }, "submit-1");
    assert.equal(conflict.status, 409);
    const routeConflict = await request(`/api/v1/versions/${digest}/transitions`, tokens.writer, submitBody, "submit-1");
    assert.equal(routeConflict.body.code, "IDEMPOTENCY_CONFLICT");
    const nextVersion = await request("/api/v1/versions", tokens.writer, {
      manifest: { ...manifest, version: "0.1.1", parent_digest: digest },
    }, "submit-next-version");
    assert.equal(nextVersion.status, 201);
    assert.notEqual(nextVersion.body.digest, digest);
    const versionConflict = await request("/api/v1/versions", tokens.writer, {
      manifest: { ...manifest, title: "Conflicting version" },
    }, "submit-conflicting-version");
    assert.equal(versionConflict.body.code, "VERSION_CONFLICT");
    assert.deepEqual(
      (await request("/api/v1/versions", tokens.writer, { manifest: { ...manifest, title: "Conflicting version" } }, "submit-conflicting-version")).body,
      versionConflict.body,
    );
    assert.equal((await request("/api/v1/versions", tokens.writer, submitBody, null)).status, 400);

    const etag = `"${digest}"`;
    const review = await request(`/api/v1/versions/${digest}/transitions`, tokens.writer, { to: "pending_review", reason: "Ready for qualification" }, "review-1", { "if-match": etag });
    assert.equal(review.body.state, "pending_review");
    const createApproval = async (target: string, key: string, expiry = new Date(Date.now() + 60_000).toISOString()) => request(
      "/api/v1/approvals", tokens.reviewer, { actorId: actor, action: "publish", target, expiresAt: expiry }, key,
    );
    const expired = await createApproval(digest, "approval-expired", new Date(Date.now() - 1000).toISOString());
    assert.equal(expired.status, 422);
    phase = "qualification and publish";
    const noL2Approval = await createApproval(digest, "approval-no-l2");
    const noL2 = await request(`/api/v1/versions/${digest}/transitions`, tokens.writer, { to: "published", reason: "publish", approvalId: noL2Approval.body.id }, "publish-no-l2", { "if-match": etag });
    assert.equal(noL2.status, 422);
    assert.equal(noL2.body.code, "L2_REQUIRED");
    assert.equal((await connectedDb.query("SELECT 1 FROM catizen.audit WHERE org_id=$1 AND actor_id=$2 AND action='publication_denied_l2:qualification_missing' AND digest=$3", [org, actor, digest])).rowCount, 1);
    const [{ id: qualification }] = (await connectedDb.query("INSERT INTO catizen.qualifications(digest,level,reviewer_id,scope) VALUES($1,2,$2,'{}') RETURNING id", [digest, reviewer])).rows;
    const evidenceDigest = `sha256:${"1".repeat(64)}`;
    const [{ id: evidence }] = (await connectedDb.query(`INSERT INTO catizen.evidence(org_id,kind,digest,visibility,object_key)
      VALUES($1,'test',$2,'public_summary',$3) RETURNING id`, [org, evidenceDigest, `${org}/${evidenceDigest}`])).rows;
    await connectedDb.query("INSERT INTO catizen.qualification_evidence VALUES($1,$2)", [qualification, evidence]);
    const wrong = await createApproval(`sha256:${"0".repeat(64)}`, "approval-wrong");
    const wrongPublish = await request(`/api/v1/versions/${digest}/transitions`, tokens.writer, { to: "published", reason: "publish", approvalId: wrong.body.id }, "publish-wrong", { "if-match": etag });
    assert.equal(wrongPublish.status, 403);
    const publishApproval = await createApproval(digest, "approval-publish");
    const published = await request(`/api/v1/versions/${digest}/transitions`, tokens.writer, { to: "published", reason: "qualified", approvalId: publishApproval.body.id }, "publish-ok", { "if-match": etag });
    assert.equal(published.status, 200);
    const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
    const sync = await syncRegistry({ address: base, publicKey, approved: [digest] });
    assert.equal(sync.summary.cursor, "1");
    assert.equal(digestJson(sync.cache.manifests[digest]), digest);
    const detail = await request(`/api/v1/versions/${digest}`);
    assert.equal(detail.headers.get("etag"), etag);
    assert.equal((await fetch(base + `/api/v1/versions/${digest}`, { headers: { "if-none-match": etag } })).status, 304);
    const supersedeApproval = await createApproval(digest, "approval-supersede");
    const superseded = await request(`/api/v1/versions/${digest}/transitions`, tokens.writer, { to: "superseded", reason: "replaced", approvalId: supersedeApproval.body.id }, "supersede-1", { "if-match": etag });
    assert.equal(superseded.body.state, "superseded");
    const supersedeSync = await syncRegistry({ address: base, publicKey, cached: sync.cache, approved: [digest] });
    assert.equal(supersedeSync.summary.cursor, "2");
    const revocation = await request("/api/v1/approvals", tokens.reviewer, { actorId: actor, action: "revoke", target: digest, expiresAt: new Date(Date.now() + 60_000).toISOString() }, "approval-revoke");
    const revoked = await request(`/api/v1/versions/${digest}/transitions`, tokens.writer, { to: "revoked", reason: "withdrawn", approvalId: revocation.body.id }, "revoke-1", { "if-match": etag });
    assert.equal(revoked.body.state, "revoked");
    const revokeSync = await syncRegistry({ address: base, publicKey, cached: supersedeSync.cache, approved: [digest] });
    assert.deepEqual(revokeSync.summary.revoked, [digest]);

    phase = "job controls and token leak check";
    const createdJob = await request("/api/v1/jobs", tokens.writer, { kind: "check", payload: { digest } }, "job-create");
    assert.equal(createdJob.status, 201);
    const jobs = await request("/api/v1/jobs", tokens.writer);
    assert.equal(jobs.body.items.length, 1);
    assert.equal((await request(`/api/v1/jobs/${createdJob.body.id}/events`, tokens.writer)).status, 200);
    const cancelled = await request(`/api/v1/jobs/${createdJob.body.id}/cancel`, tokens.writer, {}, "job-cancel");
    assert.equal(cancelled.body.state, "cancelled");
    assert.equal((await request(`/api/v1/jobs/${createdJob.body.id}`, tokens.writer)).body.state, "cancelled");

    phase = "repository and repair evidence";
    const [{ id: repoId }] = (await connectedDb.query(
      "INSERT INTO catizen.repositories(org_id,repo_ref) VALUES($1,'owner/repo') RETURNING id", [org],
    )).rows;
    const oldSha = "f".repeat(40);
    const currentSha = "a".repeat(40);
    await connectedDb.query(`INSERT INTO catizen.snapshots(org_id,repo_id,commit_sha,index_status,created_at)
      VALUES($1,$2,$3,'ready',now()-interval '1 minute'),($1,$2,$4,'ready',now())`, [org, repoId, oldSha, currentSha]);
    await connectedDb.query("INSERT INTO catizen.subscriptions(org_id,repo_id,digest,enforced) VALUES($1,$2,$3,true)", [org, repoId, digest]);
    const repo = await request(`/api/v1/repositories/${repoId}`, tokens.writer);
    assert.equal(repo.body.latestSnapshot.commitSha, currentSha);
    assert.deepEqual(repo.body.subscriptions, [{ digest, enforced: true, state: "revoked" }]);
    const [{ id: runId }] = (await connectedDb.query(`INSERT INTO catizen.runs(org_id,job_id,snapshot_id,manifest_digest,adapter_digest,outcome,bundle_digest)
      VALUES($1,$2,$3,$4,$5,'FAIL',$5) RETURNING id`, [org, createdJob.body.id, repo.body.latestSnapshot.id, digest, evidenceDigest])).rows;
    assert.equal((await request(`/api/v1/runs/${runId}`, tokens.writer)).body.outcome, "FAIL");
    const [{ id: findingId }] = (await connectedDb.query(`INSERT INTO catizen.findings(org_id,run_id,oracle_id,target_sha)
      VALUES($1,$2,'settles',$3) RETURNING id`, [org, runId, currentSha])).rows;
    assert.deepEqual((await request(`/api/v1/repositories/${repoId}`, tokens.writer)).body.findings, [
      { id: findingId, oracleId: "settles", runId, targetSha: currentSha },
    ]);
    const diff = "@@ -1 +1 @@\n-before\n+after\n";
    const diffDigest = `sha256:${createHash("sha256").update(diff).digest("hex")}`;
    const verification = { frozen: { manifestDigest: digest }, targetChecks: [{ exitCode: 0 }] };
    await assert.rejects(connectedDb.query(`INSERT INTO catizen.patches(org_id,finding_id,diff_digest,verification_state,diff)
      VALUES($1,$2,$3,'verified','changed')`, [org, findingId, diffDigest]), { code: "23514" });
    await connectedDb.query(`INSERT INTO catizen.patches(org_id,finding_id,diff_digest,verification_state,diff,verification)
      VALUES($1,$2,$3,'verified',$4,$5),($1,$2,$6,'pending',NULL,NULL)`, [org, findingId, diffDigest, diff, verification, evidenceDigest]);
    const patchPath = `/api/v1/patches/${findingId}`;
    assert.equal((await request(patchPath, tokens.writer)).body.code, "PATCH_DIGEST_REQUIRED");
    const exactPatch = `${patchPath}?digest=${encodeURIComponent(diffDigest)}`;
    const repairReview = await request(exactPatch, tokens.writer);
    assert.equal(repairReview.body.diff, diff);
    assert.deepEqual(repairReview.body.verification, verification);
    assert.equal(repairReview.body.approved, false);
    const repairApproval = await request("/api/v1/approvals", tokens.reviewer, {
      actorId: actor, action: "repair_pr", target: diffDigest, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }, "approve-repair");
    assert.equal(repairApproval.status, 201);
    assert.equal((await request(exactPatch, tokens.writer)).body.approved, true);
    assert.ok(responses.every((text) => !Object.values(tokens).some((token) => text.includes(token))), "no response contains a bearer token");
  } catch (error) {
    console.error(`API integration test failed during ${phase}`, error);
    try { console.error(execFileSync("docker", ["logs", name], { encoding: "utf8" }).slice(-3000)); } catch { /* container already gone */ }
    throw error;
  } finally {
    server?.kill("SIGTERM");
    if (server && server.exitCode === null) await Promise.race([new Promise<void>((resolve) => server?.once("close", () => resolve())), delay(2000)]);
    await db?.end().catch(() => undefined);
    try { execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" }); } catch { /* already removed */ }
    await rm(temp, { recursive: true, force: true });
  }
});
