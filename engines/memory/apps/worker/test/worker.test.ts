import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import pg from "pg";
import { LeasedWorker } from "../src/worker.ts";
import type { WorkerConfig } from "../src/config.ts";
import type { JobHandler } from "../src/jobs.ts";

const image = "pgvector/pgvector@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd";
const dockerProblem = (() => {
  const result = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: 15_000 });
  if (result.error) return `Docker is unavailable: ${result.error.message}`;
  if (result.status !== 0) return `Docker is unavailable: ${(result.stderr || "docker info failed").trim()}`;
  return null;
})();

let container: string | undefined;
let databaseUrl = "";
let pool: pg.Pool | undefined;
let db: pg.Client | undefined;

function integrationTest(name: string, fn: () => Promise<void>): void {
  test(name, dockerProblem ? { skip: dockerProblem } : {}, fn);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function run(command: string, args: string[], options: { input?: string; timeout?: number } = {}) {
  return spawnSync(command, args, { ...options, encoding: "utf8" });
}

async function waitForDatabase(): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const ready = run("docker", ["exec", container!, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"], { timeout: 5_000 });
    if (ready.status === 0) return;
    await sleep(250);
  }
  throw new Error("The PostgreSQL test container did not become ready");
}

function configFor(orgId: string, overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    databaseUrl,
    orgId,
    workerId: randomUUID(),
    leaseSeconds: 5,
    pollMs: 10,
    checkRoots: { repos: [], locks: [] },
    maxConcurrency: 2,
    port: 1,
    ...overrides,
  };
}

async function tenant(): Promise<{ orgId: string; actorId: string }> {
  const org = await db!.query(
    "INSERT INTO catizen.organizations (slug) VALUES ($1) RETURNING id",
    [`org-${randomUUID()}`],
  );
  const user = await db!.query(
    "INSERT INTO catizen.users (subject) VALUES ($1) RETURNING id",
    [`user-${randomUUID()}`],
  );
  const orgId = org.rows[0].id as string;
  const actorId = user.rows[0].id as string;
  await db!.query(
    "INSERT INTO catizen.memberships (org_id, user_id, role) VALUES ($1, $2, 'member')",
    [orgId, actorId],
  );
  return { orgId, actorId };
}

async function insertJob(
  orgId: string,
  actorId: string,
  options: { kind?: string; input?: unknown; maxAttempts?: number; attempt?: number } = {},
): Promise<string> {
  const result = await db!.query(
    `INSERT INTO catizen.jobs (org_id, actor_id, kind, request_hash, idempotency_key, input, max_attempts, attempt)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) RETURNING id`,
    [
      orgId,
      actorId,
      options.kind ?? "check",
      `sha256:${"0".repeat(64)}`,
      `key-${randomUUID()}`,
      JSON.stringify(options.input ?? {}),
      options.maxAttempts ?? 3,
      options.attempt ?? 0,
    ],
  );
  return result.rows[0].id as string;
}

async function jobRow(id: string): Promise<Record<string, unknown>> {
  const result = await db!.query("SELECT * FROM catizen.jobs WHERE id = $1", [id]);
  return result.rows[0] as Record<string, unknown>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Worker exited with code ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (response.status === 200) return;
    } catch {
      await sleep(50);
    }
    await sleep(50);
  }
  throw new Error("The worker health endpoint did not become ready");
}

function waitForExit(child: ChildProcess, milliseconds: number): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The worker did not exit before the deadline")), milliseconds);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

before(async () => {
  if (dockerProblem) return;
  container = `catizen-worker-${randomUUID().slice(0, 8)}`;
  const started = run("docker", [
    "run", "--rm", "-d", "--name", container,
    "-p", "127.0.0.1::5432",
    "-e", "POSTGRES_HOST_AUTH_METHOD=trust",
    image,
  ], { timeout: 120_000 });
  assert.equal(started.status, 0, started.stderr);
  await waitForDatabase();
  const published = run("docker", [
    "inspect", "-f", '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}', container,
  ], { timeout: 10_000 });
  const hostPort = published.stdout.trim();
  assert.match(hostPort, /^[0-9]+$/, published.stderr);
  databaseUrl = `postgres://postgres@127.0.0.1:${hostPort}/postgres`;
  for (const migration of ["001_initial.sql", "002_public_registry.sql"]) {
    const sql = await readFile(fileURLToPath(new URL(`../../../infra/db/${migration}`, import.meta.url)), "utf8");
    const applied = run("docker", [
      "exec", "-i", container, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres",
    ], { input: sql, timeout: 60_000 });
    assert.equal(applied.status, 0, applied.stderr);
  }
  pool = new pg.Pool({ connectionString: databaseUrl, max: 8 });
  db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  await db.query("SELECT 1");
});

after(async () => {
  await db?.end().catch(() => undefined);
  await pool?.end().catch(() => undefined);
  if (container) run("docker", ["rm", "-f", container], { timeout: 30_000 });
});

integrationTest("a claimed job settles as succeeded", async () => {
  const { orgId, actorId } = await tenant();
  const jobId = await insertJob(orgId, actorId, { kind: "check" });
  const worker = new LeasedWorker({
    config: configFor(orgId),
    pool,
    serveMetrics: false,
    retryDelaySeconds: 0,
    handlers: { check: async () => ({ state: "succeeded", outcome: { ok: true } }) },
  });
  assert.equal(await worker.processNext(), true);
  const row = await jobRow(jobId);
  assert.equal(row.state, "succeeded");
  assert.deepEqual(row.result, { ok: true });
  assert.equal(worker.metrics.counters.claimed, 1);
  assert.equal(worker.metrics.counters.succeeded, 1);
});

integrationTest("a thrown handler retries and then fails terminally", async () => {
  const { orgId, actorId } = await tenant();
  const jobId = await insertJob(orgId, actorId, { kind: "check", maxAttempts: 3 });
  const logs: string[] = [];
  const boom: JobHandler = async () => {
    throw new Error(`handler exploded while using ${databaseUrl}`);
  };
  const worker = new LeasedWorker({
    config: configFor(orgId),
    pool,
    serveMetrics: false,
    retryDelaySeconds: 0,
    handlers: { check: boom },
    log: (line) => logs.push(line),
  });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (!(await worker.processNext())) break;
    if ((await jobRow(jobId)).state === "failed") break;
  }
  const row = await jobRow(jobId);
  assert.equal(row.state, "failed");
  assert.equal(row.attempt, 3);
  assert.deepEqual(row.result, { code: "HANDLER_ERROR" });
  assert.equal(worker.metrics.counters.failed, 1);
  assert.equal(worker.metrics.counters.retried, 2);
  assert.ok(logs.length > 0);
  for (const line of logs) assert.ok(!line.includes(databaseUrl), "logs must redact the database URL");
});

integrationTest("an unknown job kind fails terminally", async () => {
  const { orgId, actorId } = await tenant();
  const jobId = await insertJob(orgId, actorId, { kind: "mystery", maxAttempts: 3 });
  const worker = new LeasedWorker({
    config: configFor(orgId),
    pool,
    serveMetrics: false,
  });
  assert.equal(await worker.processNext(), true);
  const row = await jobRow(jobId);
  assert.equal(row.state, "failed");
  assert.deepEqual(row.result, { code: "UNKNOWN_JOB_KIND" });
  assert.equal(worker.metrics.counters.failed, 1);
});

integrationTest("an expired lease is reclaimed and the first settle is rejected", async () => {
  const { orgId, actorId } = await tenant();
  const jobId = await insertJob(orgId, actorId, { kind: "check", maxAttempts: 3 });
  const gate = deferred();
  const started = deferred();
  const first = new LeasedWorker({
    config: configFor(orgId, { leaseSeconds: 1 }),
    pool,
    serveMetrics: false,
    handlers: {
      check: async () => {
        started.resolve();
        await gate.promise;
        return { state: "succeeded", outcome: { worker: "first" } };
      },
    },
  });
  const firstRun = first.processNext();
  try {
    await started.promise;
    const claimed = await jobRow(jobId);
    assert.equal(claimed.state, "running");
    await db!.query(
      "UPDATE catizen.jobs SET lease_until = statement_timestamp() - interval '1 second' WHERE id = $1",
      [jobId],
    );
    const second = new LeasedWorker({
      config: configFor(orgId),
      pool,
      serveMetrics: false,
      handlers: { check: async () => ({ state: "succeeded", outcome: { worker: "second" } }) },
    });
    assert.equal(await second.processNext(), true);
    const reclaimed = await jobRow(jobId);
    assert.equal(reclaimed.state, "succeeded");
    assert.equal(reclaimed.attempt, 2);
    assert.deepEqual(reclaimed.result, { worker: "second" });
    gate.resolve();
    await firstRun;
    assert.equal(first.metrics.counters.lostLease, 1);
  } finally {
    gate.resolve();
  }
});

integrationTest("shutdown stops claiming and waits for an in-flight job", async () => {
  const { orgId, actorId } = await tenant();
  const jobId = await insertJob(orgId, actorId, { kind: "check", maxAttempts: 3 });
  const gate = deferred();
  const started = deferred();
  const worker = new LeasedWorker({
    config: configFor(orgId, { pollMs: 10 }),
    pool,
    serveMetrics: false,
    handlers: {
      check: async () => {
        started.resolve();
        await gate.promise;
        return { state: "succeeded", outcome: { drained: true } };
      },
    },
  });
  await worker.start();
  await started.promise;
  let stopped = false;
  const stopping = worker.stop(5_000).then(() => {
    stopped = true;
  });
  await sleep(100);
  assert.equal(stopped, false);
  gate.resolve();
  await stopping;
  const row = await jobRow(jobId);
  assert.equal(row.state, "succeeded");
  assert.deepEqual(row.result, { drained: true });
  await worker.stop();
});

integrationTest("the entrypoint serves health and metrics and exits on SIGTERM", async () => {
  const { orgId, actorId } = await tenant();
  await insertJob(orgId, actorId, { kind: "mystery", maxAttempts: 3 });
  const port = await freePort();
  const output: string[] = [];
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/worker.ts", import.meta.url))], {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      CATIZEN_ORG_ID: orgId,
      WORKER_ID: randomUUID(),
      LEASE_SECONDS: "5",
      POLL_MS: "20",
      MAX_CONCURRENCY: "1",
      WORKER_PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  try {
    await waitForHealth(port, child);
    const metrics = await fetch(`http://127.0.0.1:${port}/metrics`);
    assert.equal(metrics.status, 200);
    const body = await metrics.text();
    for (const counter of ["claimed", "succeeded", "failed", "retried", "lost_lease"]) {
      assert.match(body, new RegExp(`^${counter} \\d+$`, "m"));
    }
    child.kill("SIGTERM");
    const code = await waitForExit(child, 10_000);
    assert.equal(code, 0, output.join(""));
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
});
