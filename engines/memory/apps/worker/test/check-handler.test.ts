import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCheckHandler } from "../src/check-handler.ts";
import type { Job } from "../src/jobs.ts";

const job = {} as Job;
const revision = "a".repeat(40);

test("check jobs may only read repositories and locks under operator-approved roots", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "catizen-worker-roots-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repos = join(dir, "repos");
  const locks = join(dir, "locks");
  const outside = join(dir, "outside");
  await Promise.all([mkdir(join(repos, "app"), { recursive: true }), mkdir(locks), mkdir(outside)]);
  await writeFile(join(locks, "catizen.lock.json"), "{}");
  await writeFile(join(outside, "attacker.lock.json"), "{}");
  await symlink(join(outside, "attacker.lock.json"), join(locks, "escape.lock.json"));
  const handler = createCheckHandler({ repos: [repos], locks: [locks] });
  const run = (payload: unknown) => handler(payload, job);

  for (const payload of [
    { repoPath: join(repos, "app"), revision, lockPath: join(outside, "attacker.lock.json") },
    { repoPath: join(repos, "app"), revision, lockPath: join(locks, "escape.lock.json") },
    { repoPath: join(repos, "app"), revision, lockPath: join(locks, "..", "outside", "attacker.lock.json") },
    { repoPath: outside, revision, lockPath: join(locks, "catizen.lock.json") },
    { repoPath: join(repos, "app"), revision, lockPath: join(locks, "missing.json") },
  ]) {
    assert.deepEqual(await run(payload), { state: "failed", outcome: { code: "PATH_NOT_ALLOWED" } }, JSON.stringify(payload));
  }
  assert.deepEqual(await createCheckHandler({ repos: [], locks: [] })(
    { repoPath: join(repos, "app"), revision, lockPath: join(locks, "catizen.lock.json") }, job),
  { state: "failed", outcome: { code: "PATH_NOT_ALLOWED" } }, "no configured roots denies every check");
  assert.deepEqual(await run({ repoPath: join(repos, "app"), revision: "HEAD", lockPath: join(locks, "catizen.lock.json") }),
    { state: "failed", outcome: { code: "INVALID_CHECK_PAYLOAD" } });
});
