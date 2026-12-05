import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { digestJson, parseManifest } from "@catizen/protocol";

const [envArgument, proofArgument, option] = process.argv.slice(2);
assert.ok(envArgument && proofArgument, "Pass the writable Compose env file and Level 3 qualification JSON");
const envFile = resolve(envArgument);
process.loadEnvFile(envFile);
const env = process.env;
const root = resolve(import.meta.dirname, "../..");
const fixture = join(root, "fixtures/cases/p-queue-241-queued-abort");
const api = `http://127.0.0.1:${env.CATIZEN_WRITABLE_API_HOST_PORT ?? 14110}`;
const marketplace = `http://127.0.0.1:${env.CATIZEN_WRITABLE_MARKETPLACE_HOST_PORT ?? 14220}`;
const directory = join(dirname(envFile), "registry-demo");
const manifest = parseManifest(JSON.parse(await readFile(join(fixture, "vaccine.json"), "utf8")));
const digest = digestJson(manifest);
const proof = JSON.parse(await readFile(resolve(proofArgument), "utf8"));
assert.equal(proof.manifestDigest, digest);
assert.equal(proof.level, 3);
assert.deepEqual(proof.stages.map(({ stage, runs }) => [stage, runs.map(({ result }) => result.status)]), [
  ["buggy", ["FAIL", "FAIL", "FAIL"]], ["fixed", ["PASS", "PASS", "PASS"]], ["transfer", ["PASS", "PASS", "PASS"]],
]);
const [buggy, , transfer] = proof.stages;
const repair = JSON.parse(await readFile(join(fixture, "repair/evidence.json"), "utf8"));
const diff = await readFile(join(fixture, "repair/repair.patch"), "utf8");
const [writer, reviewer, readToken] = [
  env.CATIZEN_DEMO_WRITER_TOKEN, env.CATIZEN_DEMO_REVIEWER_TOKEN, env.CATIZEN_MARKETPLACE_API_TOKEN,
];
assert.ok([writer, reviewer, readToken].every((token) => /^[a-f0-9]{64}$/.test(token ?? "")), "Set the three disposable demo tokens");
const org = env.CATIZEN_ORG_ID;
const hash = (input) => createHash("sha256").update(input).digest("hex");
const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;
const compose = ["compose", "-p", "catizen-demo", "-f", "infra/compose/compose.yaml", "-f", "infra/compose/compose.writable.yaml", "--env-file", envFile];
function sql(input) {
  return execFileSync("docker", [...compose, "exec", "-T", "postgres", "sh", "-c",
    'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
  { cwd: root, input: `SET standard_conforming_strings=on; SET search_path=catizen,public;\n${input}`, encoding: "utf8" }).trim();
}

async function request(route, expected, token, body, ifMatch) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  if (body !== undefined) Object.assign(headers, { "content-type": "application/json", "idempotency-key": randomUUID() });
  if (ifMatch) headers["if-match"] = `"${digest}"`;
  const response = await fetch(api + route, {
    method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json();
  assert.equal(response.status, expected, `${route}: ${result.code ?? response.status}`);
  return result;
}

const versionRoute = `/api/v1/versions/${digest}`;
const repoPaths = [join(directory, "source"), join(directory, "recipient")];
const keyLocation = env.CATIZEN_REGISTRY_SIGNING_KEY_FILE;
assert.ok(keyLocation, "Set CATIZEN_REGISTRY_SIGNING_KEY_FILE");
const publicKeyPath = join(directory, "registry-public.pem");
const signingKeyPath = resolve(root, "infra/compose", keyLocation);
const approve = (actorId, action, target = digest) => request("/api/v1/approvals", 201, reviewer, {
  actorId, action, target, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
});

function syncBoth(expectedSequence, revoked) {
  for (const repo of repoPaths) {
    const result = spawnSync(process.execPath, [join(root, "packages/cli/src/cli.ts"), "sync", "--registry", api,
      "--key", publicKeyPath, "--repo", repo], { encoding: "utf8", timeout: 30_000 });
    if (result.error) throw result.error;
    assert.equal(result.status, revoked ? 2 : 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.cursor, expectedSequence);
    assert.deepEqual(summary.revoked, revoked ? [digest] : []);
    assert.deepEqual(summary.cached, revoked ? [] : [digest]);
  }
}

assert.equal((await request("/healthz", 200)).ready, true);
if (option === "--revoke") {
  const { actor } = JSON.parse(await readFile(join(directory, "links.json"), "utf8"));
  const approval = await approve(actor, "revoke");
  const change = await request(`${versionRoute}/transitions`, 200, writer, {
    to: "revoked", reason: "Demonstrate revocation propagation", approvalId: approval.id,
  }, true);
  assert.equal((await request(versionRoute, 410)).state, "revoked");
  syncBoth(change.sequence, true);
  console.log("Revocation verified. Both local repository syncs refused the pinned digest.");
} else {
  assert.deepEqual((await request("/api/v1/vaccines", 200)).items, [], "Use a fresh disposable Compose project");
  await mkdir(directory, { mode: 0o700 });
  const actor = randomUUID();
  const reviewerId = randomUUID();
  sql(`BEGIN;
    INSERT INTO organizations(id,slug) VALUES(${literal(org)},'catizen-demo');
    INSERT INTO users(id,subject) VALUES(${literal(actor)},'demo-writer'),(${literal(reviewerId)},'demo-reviewer');
    INSERT INTO memberships VALUES(${literal(org)},${literal(actor)},'member'),(${literal(org)},${literal(reviewerId)},'reviewer');
    INSERT INTO api_tokens(token_hash,user_id,org_id,scopes) VALUES
      (decode(${literal(hash(writer))},'hex'),${literal(actor)},${literal(org)},ARRAY['registry:write','jobs:write']),
      (decode(${literal(hash(reviewer))},'hex'),${literal(reviewerId)},${literal(org)},ARRAY['registry:approve']),
      (decode(${literal(hash(readToken))},'hex'),${literal(actor)},${literal(org)},ARRAY['read']);
    COMMIT;`);

  assert.equal((await request("/api/v1/versions", 201, writer, { manifest })).digest, digest);
  await request(`${versionRoute}/transitions`, 200, writer, { to: "pending_review", reason: "Reviewed queued cancellation contract" }, true);
  const approval = await approve(actor, "publish");
  const transition = { to: "published", reason: "Source qualified and transferred to Qyu", approvalId: approval.id };
  assert.equal((await request(`${versionRoute}/transitions`, 422, writer, transition, true)).code, "L2_REQUIRED");
  const proofDigest = digestJson(proof);
  sql(`WITH q AS (
      INSERT INTO qualifications(digest,level,reviewer_id,scope)
      VALUES(${literal(digest)},3,${literal(reviewerId)},'{"case":"queued-abort","transfer":"Qyu"}') RETURNING id
    ), e AS (
      INSERT INTO evidence(org_id,kind,source_uri,digest,visibility,object_key)
      VALUES(${literal(org)},'replay',${literal(manifest.provenance.source_url)},${literal(proofDigest)},
        'public_summary',${literal(`${org}/${proofDigest}`)}) RETURNING id
    ) INSERT INTO qualification_evidence SELECT q.id,e.id FROM q,e;`);
  const published = await request(`${versionRoute}/transitions`, 200, writer, transition, true);
  assert.equal((await request(versionRoute, 200)).level, 3);

  const publicKey = createPublicKey(createPrivateKey(await readFile(signingKeyPath))).export({ format: "pem", type: "spki" });
  await writeFile(publicKeyPath, publicKey);
  const localLock = { schema_version: 1, vaccines: [{ digest }] };
  for (const repo of repoPaths) {
    execFileSync("git", ["init", "-q", repo]);
    await writeFile(join(repo, "catizen.lock.json"), JSON.stringify(localLock));
  }
  syncBoth(published.sequence, false);

  const job = await request("/api/v1/jobs", 201, writer, {
    kind: "check", payload: { repoPath: "/outside-approved-repos", lockPath: "/outside-approved-locks", revision: transfer.revision },
  });
  let settled;
  for (let attempt = 0; attempt < 40; attempt++) {
    settled = await request(`/api/v1/jobs/${job.id}`, 200, readToken);
    if (settled.state === "failed") break;
    await delay(250);
  }
  assert.equal(settled?.result?.code, "PATH_NOT_ALLOWED", "Worker refused the out-of-scope check");
  const firstRun = buggy.runs[0];
  const [repoId, runId, findingId] = sql(`WITH repo AS (
      INSERT INTO repositories(org_id,repo_ref) VALUES(${literal(org)},${literal(buggy.repository)}) RETURNING id
    ), snapshot AS (
      INSERT INTO snapshots(org_id,repo_id,commit_sha,index_status,lock_digest)
      SELECT ${literal(org)},id,${literal(buggy.revision)},'pending',${literal(digestJson(localLock))} FROM repo RETURNING id
    ), subscription AS (
      INSERT INTO subscriptions(org_id,repo_id,digest,enforced)
      SELECT ${literal(org)},id,${literal(digest)},true FROM repo
    ), imported AS (
      INSERT INTO jobs(org_id,actor_id,kind,state,request_hash,idempotency_key,input,result)
      VALUES(${literal(org)},${literal(actor)},'imported_replay','succeeded',${literal(proofDigest)},'queue-replay','{}',
        ${literal(JSON.stringify(firstRun.result))}) RETURNING id
    ), run AS (
      INSERT INTO runs(org_id,job_id,snapshot_id,manifest_digest,adapter_digest,outcome,bundle_digest)
      SELECT ${literal(org)},imported.id,snapshot.id,${literal(digest)},${literal(firstRun.adapterDigest)},'FAIL',
        ${literal(firstRun.outputDigest)} FROM snapshot,imported RETURNING id
    ), finding AS (
      INSERT INTO findings(org_id,run_id,oracle_id,target_sha)
      SELECT ${literal(org)},id,'queued-abort-settlement',${literal(buggy.revision)} FROM run RETURNING id
    ), patch AS (
      INSERT INTO patches(org_id,finding_id,diff_digest,verification_state,diff,verification)
      SELECT ${literal(org)},id,${literal(repair.patchDigest)},'verified',${literal(diff)},
        ${literal(JSON.stringify({ frozen: repair.frozen, targetChecks: repair.targetChecks }))} FROM finding
    ) SELECT repo.id,run.id,finding.id FROM repo,run,finding;`).split("|");
  assert.equal((await request(`/api/v1/repositories/${repoId}`, 200, readToken)).latestSnapshot.commitSha, buggy.revision);
  assert.equal((await request(`/api/v1/runs/${runId}`, 200, readToken)).outcome, "FAIL");
  const patchRoute = `/api/v1/patches/${findingId}`;
  assert.equal((await request(patchRoute, 200, readToken)).diff, diff);
  await approve(actor, "repair_pr", repair.patchDigest);
  assert.equal((await request(patchRoute, 200, readToken)).approved, true);

  const links = {
    actor, vaccine: `${marketplace}/vaccines/${digest}`, repository: `${marketplace}/repositories/${repoId}`,
    deniedJob: `${marketplace}/jobs/${job.id}`, run: `${marketplace}/runs/${runId}`, repair: `${marketplace}/patches/${findingId}`,
    publish: `${marketplace}/publish?digest=${encodeURIComponent(digest)}`,
  };
  await writeFile(join(directory, "links.json"), JSON.stringify(links, null, 2));
  console.log("Verified L2 denial, signed Level 3 publish and sync, worker path denial, and exact repair approval.");
  console.log(JSON.stringify(links, null, 2));
}
