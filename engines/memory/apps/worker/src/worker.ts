import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import pg from "pg";
import type { Pool } from "pg";
import { loadConfig } from "./config.ts";
import type { WorkerConfig } from "./config.ts";
import { createCheckHandler } from "./check-handler.ts";
import type { Job, JobHandlers, NextState } from "./jobs.ts";
import { Metrics } from "./metrics.ts";

type SettledState = "queued" | NextState;

interface WorkerOptions {
  config: WorkerConfig;
  pool?: Pool;
  handlers?: JobHandlers;
  retryDelaySeconds?: number;
  serveMetrics?: boolean;
  shutdownGraceMs?: number;
  log?: (line: string) => void;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return "Non-error rejection";
}

export class LeasedWorker {
  readonly metrics = new Metrics();
  private readonly config: WorkerConfig;
  private readonly pool: Pool;
  private readonly ownsPool: boolean;
  private readonly handlers: JobHandlers;
  private readonly retryDelaySeconds: number;
  private readonly serveMetrics: boolean;
  private readonly shutdownGraceMs: number;
  private readonly log: (line: string) => void;
  private readonly secrets: string[];
  private readonly inFlight = new Set<Promise<void>>();
  private running = false;
  private stopping = false;
  private started = false;
  private stopped?: Promise<void>;
  private stopResolve?: () => void;
  private polling?: Promise<void>;
  private server?: Server;

  constructor(options: WorkerOptions) {
    this.config = options.config;
    this.pool = options.pool ?? new pg.Pool({
      connectionString: options.config.databaseUrl,
      max: Math.max(options.config.maxConcurrency + 1, 4),
      connectionTimeoutMillis: 5_000,
      statement_timeout: 30_000,
    });
    this.ownsPool = options.pool === undefined;
    this.handlers = options.handlers ?? { check: createCheckHandler(options.config.checkRoots) };
    this.retryDelaySeconds = options.retryDelaySeconds ?? 1;
    this.serveMetrics = options.serveMetrics ?? true;
    this.shutdownGraceMs = options.shutdownGraceMs ?? Math.min(options.config.leaseSeconds * 1_000, 10_000);
    this.log = options.log ?? ((line) => console.error(line));
    this.secrets = [options.config.databaseUrl];
    try {
      const password = new URL(options.config.databaseUrl).password;
      if (password) this.secrets.push(password);
    } catch {
      this.secrets.push();
    }
  }

  async start(): Promise<void> {
    if (this.started) throw new Error("The worker has already started");
    this.started = true;
    if (this.serveMetrics) await this.listen();
    this.running = true;
    this.stopped = new Promise<void>((resolve) => {
      this.stopResolve = resolve;
    });
    void this.tick();
  }

  async stop(graceMs = this.shutdownGraceMs): Promise<void> {
    if (this.stopped && this.stopping) return this.stopped;
    this.stopping = true;
    this.running = false;
    if (this.polling) await Promise.race([this.polling, delay(Math.min(graceMs, 1_000))]);
    const pending = [...this.inFlight];
    if (pending.length > 0) await Promise.race([Promise.allSettled(pending), delay(Math.max(0, graceMs))]);
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server?.close(() => resolve());
      });
      this.server = undefined;
    }
    if (this.ownsPool) await this.pool.end();
    this.stopResolve?.();
    if (this.stopped) await this.stopped;
  }

  async processNext(): Promise<boolean> {
    if (this.stopping) return false;
    const job = await this.claim();
    if (!job) return false;
    this.metrics.claim();
    await this.process(job);
    return true;
  }

  private async tick(): Promise<void> {
    while (this.running) {
      this.polling = this.poll().catch((error: unknown) => {
        this.log(`Polling failed: ${this.redact(errorText(error))}`);
      });
      await this.polling;
      this.polling = undefined;
      if (!this.running) break;
      await delay(this.config.pollMs);
    }
  }

  private async poll(): Promise<void> {
    while (this.running && !this.stopping && this.inFlight.size < this.config.maxConcurrency) {
      const job = await this.claim();
      if (!job) return;
      this.metrics.claim();
      const task = this.process(job);
      this.inFlight.add(task);
      void task.finally(() => this.inFlight.delete(task));
    }
  }

  private async claim(): Promise<Job | null> {
    const result = await this.pool.query(
      "SELECT * FROM catizen.claim_job($1, $2, make_interval(secs => $3::double precision))",
      [this.config.orgId, this.config.workerId, this.config.leaseSeconds],
    );
    return (result.rows[0] as Job | undefined) ?? null;
  }

  private async process(job: Job): Promise<void> {
    const result = await this.execute(job);
    let settled: boolean;
    try {
      settled = await this.settle(job, result.state, result.outcome);
    } catch (error) {
      this.log(`Job ${job.id} could not be settled: ${this.redact(errorText(error))}`);
      return;
    }
    if (!settled) {
      this.metrics.loseLease();
      this.log(`Job ${job.id} lost its lease and its result was dropped`);
      return;
    }
    if (result.state === "succeeded") {
      this.metrics.succeed();
    } else if (result.state === "failed") {
      this.metrics.fail();
    } else if (result.state === "queued") {
      if (job.attempt >= job.max_attempts) this.metrics.fail();
      else this.metrics.retry();
    }
  }

  private async execute(job: Job): Promise<{ state: SettledState; outcome: unknown }> {
    if (!Object.hasOwn(this.handlers, job.kind)) {
      return { state: "failed", outcome: { code: "UNKNOWN_JOB_KIND" } };
    }
    const handler = this.handlers[job.kind];
    if (!handler) return { state: "failed", outcome: { code: "UNKNOWN_JOB_KIND" } };
    try {
      return await handler(job.input, job);
    } catch (error) {
      this.log(`Job ${job.id} handler threw: ${this.redact(errorText(error))}`);
      return { state: "queued", outcome: { code: "HANDLER_ERROR" } };
    }
  }

  private async settle(job: Job, state: SettledState, outcome: unknown): Promise<boolean> {
    const retryDelay = state === "queued" ? this.retryDelaySeconds : 0;
    const result = await this.pool.query(
      `SELECT catizen.settle_job(
        $1, $2, $3, $4, $5::catizen.job_state, $6::jsonb,
        make_interval(secs => $7::double precision)
      ) AS settled`,
      [this.config.orgId, job.id, this.config.workerId, job.lease_token, state, JSON.stringify(outcome), retryDelay],
    );
    return (result.rows[0] as { settled: boolean } | undefined)?.settled === true;
  }

  private redact(value: string): string {
    let result = value;
    for (const secret of this.secrets) result = result.split(secret).join("[redacted]");
    return result;
  }

  private listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((request, response) => {
        void this.respond(request, response);
      });
      server.once("error", reject);
      server.listen(this.config.port, "127.0.0.1", () => {
        server.off("error", reject);
        this.server = server;
        resolve();
      });
    });
  }

  private send(response: ServerResponse, status: number, type: string, body: string): void {
    response.writeHead(status, {
      "content-type": type,
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
    }).end(body);
  }

  private async respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "GET") {
      response.setHeader("allow", "GET");
      this.send(response, 405, "text/plain; charset=utf-8", "method not allowed\n");
      return;
    }
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/healthz") {
      try {
        await this.pool.query("SELECT 1");
        this.send(response, 200, "application/json; charset=utf-8", JSON.stringify({ ready: true }));
      } catch {
        this.send(response, 503, "application/json; charset=utf-8", JSON.stringify({ ready: false }));
      }
      return;
    }
    if (pathname === "/metrics") {
      this.send(response, 200, "text/plain; charset=utf-8", this.metrics.render());
      return;
    }
    this.send(response, 404, "text/plain; charset=utf-8", "not found\n");
  }
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  let config: WorkerConfig;
  try {
    config = loadConfig(env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid worker configuration");
    process.exitCode = 1;
    return;
  }
  const worker = new LeasedWorker({ config });
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`Worker ${config.workerId} received ${signal}, waiting for in-flight jobs`);
    await worker.stop();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
  try {
    await worker.start();
    console.log(`Worker ${config.workerId} claiming jobs for organization ${config.orgId}`);
  } catch (error) {
    console.error(`Worker could not start: ${error instanceof Error ? error.message : "unknown error"}`);
    await worker.stop(0);
    process.exitCode = 1;
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) await main();
