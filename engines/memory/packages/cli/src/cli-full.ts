#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { checkRepository, compileQueueBinding, matchVaccineToRepository, planProtection, planQueueBinding,
  qualifyManifest, RegistrySyncError } from "@catizen/engine";
import { indexRepository } from "@catizen/indexer";
import { createInferenceClient, inspectEnvironment, loadInferenceConfig, ProviderError } from "@catizen/inference";
import { draftFromManifest, extractSourceClaims, importDraft, importSource, SourceUnavailableError } from "@catizen/ingest";
import { startMcpServer } from "@catizen/mcp";
import { configureFixSync, resolveHostedSieEnvironment } from "@catizen/mcp/fix-sync";
import { runDiscoverCommand } from "./discover.ts";
import { runGraphCommand, runPropagateCommand } from "./network.ts";
import { runLibraryCommand } from "./library.ts";
import { runGuardCommand, runImmunityCommand, runPreflightCommand, writeCiWorkflow } from "./immunity.ts";
import { digestJson, parseManifest } from "@catizen/protocol";
import { runAuthCommand } from "./auth.ts";
import { initMcpOnboarding, inspectAgentConfig, parseMcpClient } from "./init-mcp.ts";
import { syncLocalRegistry } from "./registry.ts";
import { evolvePlan, initLock, replayEvidence, verifyRepairPlan } from "./workflows.ts";

const help = `Usage: catizen <command> [options]

  auth login [--no-browser]                   Sign in via your browser and select an organization
  auth status [--json]                        Show your active account, organization, and sharing mode
  auth logout                                 Revoke your saved CLI session and remove local credentials
  mcp [--lean]                                Start the fix memory MCP server over stdio
  init [--repo <path>] [--force]              Create an empty catizen.lock.json
  init --mcp [--repo <path>]                  Add fix memory MCP config and agent guidance
       [--client claude|codex|cursor|opencode|all]
       [--hooks]                              Also install provider hooks for the selected client(s)
  doctor [--json]                             Check local tools and SIE configuration
  doctor --mcp [--repo <path>] [--json]       Check fix memory agent files, store, SIE, and team sync
  validate <manifest.json> [--json]            Validate a vaccine and print its digest
  import <github-url> [--extract] [--draft]    Read public source evidence or propose a draft as JSON
  import <manifest.json> --draft              Import a local manifest as an unqualified draft
  index [--repo <path>] [--revision <ref>]      Inspect a pinned local Git snapshot
        [--base <ref>] [--json]
  scan --vaccine <manifest.json>               Rank evidence in a pinned local Git snapshot
       [--repo <path>] [--revision <ref>] [--sie] [--json [--binding]]
  qualify <manifest.json> --plan <plan.json>  Replay reviewed source and transfer stages as JSON
  sync --registry <origin> --key <pem>       Verify registry changes and cache approved manifests
       [--repo <path>]
  check --lock <catizen.lock.json>         Run approved checks at the exact repository revision
        [--repo <path>] [--revision <ref>] [--changed --base <ref>] [--json]
  protect --task <text> --vaccine <path>    Suggest relevant checks from local manifests
  preflight --task <text> [--repo <path>]     Known-failure constraints for an implementation request
            [--json] [--hook]
  guard [--repo <path>] [--base <ref>] [--require-signed]        Re-run protections from .catizen/immunity.lock.json
        [--all] [--json] [--hook]             (exit 0 pass, 1 regression, 2 inconclusive, 3 invalid)
  immunity keygen|sign|verify|list|push|pull|approve|reject       Manage signing, sync, and review this repository's immunity state
  discover --scenario <file> [--repo <path>]  Explore timing, cancellation, retry and state variations for
           [--corrected <path>] [--emit]      new failures; minimize, emit tests, qualify derivatives
           [--protect] [--save] [--coordinate] (exit 0 none, 1 discovered, 2 inconclusive)
  propagate [--enable|--disable] [--run]      Match newly synced fixes to this repo and run affected
            [--repo <path>] [--all] [--json]  protections and explorations (opt-in)
  graph [--family <name>] [--json|--dot]      Immunity graph of families, fixes, protections, discoveries
  library stats [--json]                      Corpus coverage by stack, family, evidence, and gaps
  library qualify --id <fixId>|--all          Replay upstream regression tests on buggy vs fixed
          [--sandbox docker|local-unsafe]     revisions (tests run in a network-less container)
  init --ci [--repo <path>]                   Add a GitHub Actions gate that runs catizen guard
  replay <evidence.json>                      Re-run one recorded sandbox run and compare its output
  repair --plan <plan.json>                   Verify a reviewed repair against its witness and checks
  evolve --plan <plan.json>                   Search reviewed mutations and print the JSON result
  --help                                      Show command help
  --version                                   Show the CLI version`;

function toolAvailable(command: string, args: string[]): boolean {
  const result = spawnSync(command, args, { stdio: "ignore", timeout: 3_000, windowsHide: true });
  return result.status === 0;
}

type Level = "ok" | "warn" | "fail";
interface McpCheck {
  id: string;
  status: Level;
  message: string;
  details?: Record<string, string | number>;
}
interface McpReport {
  status: Level;
  exitCode: 0 | 1;
  repo: string;
  checks: McpCheck[];
}
type SyncState =
  | { state: "unset" }
  | { state: "invalid"; message: string }
  | { state: "ready"; endpoint: URL; token: string; namespace: string; source: "env" | "auth-file"; orgSlug?: string };

const MCP_PROBE_TIMEOUT_MS = 2_000;
const REMOTE_MCP_PROBE_TIMEOUT_MS = 8_000;

// Errors here are fixed messages: the token and URL are never interpolated into output.
function fixSyncState(env: NodeJS.ProcessEnv): SyncState {
  try {
    const configured = configureFixSync(env);
    return configured ? { state: "ready", ...configured } : { state: "unset" };
  } catch (error) {
    if (error instanceof TypeError) return { state: "invalid", message: "CATIZEN_API_URL must be an absolute URL" };
    return { state: "invalid", message: error instanceof Error ? error.message : "Invalid fix sync configuration" };
  }
}

async function probe(url: URL, headers: Record<string, string>): Promise<{ response: Response } | { error: string }> {
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1" || url.hostname === "[::1]";
  const timeoutMs = loopback ? MCP_PROBE_TIMEOUT_MS : REMOTE_MCP_PROBE_TIMEOUT_MS;
  try {
    return { response: await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) }) };
  } catch (error) {
    return { error: error instanceof Error && error.name === "TimeoutError" ? "timed out" : "unreachable" };
  }
}

function inspectFixDatabase(path: string, teamScoped: boolean): McpCheck {
  if (!existsSync(path)) {
    return { id: "fix-db", status: "ok", message: "not initialized yet; the database is created on first use" };
  }
  const scope = teamScoped ? "team-scoped" : "local";
  let handle: DatabaseSync;
  try {
    handle = new DatabaseSync(path, { readOnly: true });
  } catch {
    return { id: "fix-db", status: "fail", message: `${scope} fix database cannot be opened` };
  }
  try {
    const initialized = handle.prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'fixes'").get();
    if (!initialized) return { id: "fix-db", status: "ok", message: "not initialized yet; the file has no Catizen schema" };
    const count = (sql: string) => Number(handle.prepare(sql).get()?.n ?? 0);
    const active = count("SELECT count(*) AS n FROM fixes f LEFT JOIN fix_state s ON s.fix_id = f.id WHERE s.retired_reason IS NULL");
    const pending = count("SELECT count(*) AS n FROM fix_events WHERE outbox IS NOT NULL");
    const quarantined = count("SELECT count(*) AS n FROM fix_sync_rejections");
    const details = { scope, active, pending, quarantined };
    if (!pending && !quarantined) {
      return { id: "fix-db", status: "ok", message: `${active} active fix(es); no pending or rejected sync events`, details };
    }
    const notes = [];
    if (pending) {
      notes.push(`${pending} outgoing sync event(s) pending${teamScoped ? ", delivered on the next search or list" : ", which needs CATIZEN_API_URL and CATIZEN_API_TOKEN to deliver"}`);
    }
    if (quarantined) notes.push(`${quarantined} sync event(s) rejected by the API and quarantined locally; list_fixes shows their codes`);
    return { id: "fix-db", status: "warn", message: `${active} active fix(es); ${notes.join("; ")}`, details };
  } catch {
    return { id: "fix-db", status: "fail", message: `${scope} fix database is not a readable Catizen store` };
  } finally {
    handle.close();
  }
}

// Probes the hosted SIE proxy served by apps/api with the same model route the inference client verifies.
async function checkHostedSie(env: NodeJS.ProcessEnv, sync: Extract<SyncState, { state: "ready" }>): Promise<McpCheck> {
  const id = "sie";
  const hosted = resolveHostedSieEnvironment(env);
  const embed = hosted.embedModel ?? "";
  const rerank = hosted.rerankModel ?? "disabled";
  const details = { embed, rerank, mode: "hosted-proxy" };
  const modelPath = embed.split("/").map(encodeURIComponent).join("/");
  const result = await probe(new URL(`${hosted.proxyBaseUrl}/v1/models/${modelPath}`), { authorization: `Bearer ${sync.token}` });
  if ("error" in result) return { id, status: "fail", message: `hosted SIE proxy unreachable within 2s (${result.error})`, details };
  await result.response.body?.cancel();
  const status = result.response.status;
  if (result.response.ok) {
    return { id, status: "ok", message: `reachable via hosted SIE proxy; embed model ${embed}, rerank model ${rerank}`, details };
  }
  if (status === 503) {
    return {
      id, status: "warn",
      message: "hosted SIE proxy is disabled or unconfigured on CATIZEN_API_URL; set SIE_BASE_URL or enable CATIZEN_SIE_PROXY=1 on the server",
      details,
    };
  }
  if (status === 401 || status === 403) {
    return { id, status: "fail", message: `hosted SIE proxy rejected authentication (HTTP ${status}); check CATIZEN_API_TOKEN`, details };
  }
  if (status === 404) {
    return { id, status: "fail", message: `hosted SIE proxy did not serve embed model ${embed} (HTTP 404)`, details };
  }
  return { id, status: "fail", message: `hosted SIE proxy returned HTTP ${status}`, details };
}

async function checkSie(env: NodeJS.ProcessEnv): Promise<McpCheck> {
  const id = "sie";
  const embed = env.SIE_EMBED_MODEL?.trim();
  const rerank = env.SIE_RERANK_MODEL?.trim() || "not set";
  const apiKey = env.SIE_API_KEY?.trim();
  const base = env.SIE_BASE_URL?.trim();
  if (!base && !apiKey) {
    const sync = fixSyncState(env);
    if (sync.state === "ready") return checkHostedSie(env, sync);
  }
  if (!base) {
    if (apiKey) {
      return { id, status: "ok", message: "SIE serverless key is set; endpoint not probed (set SIE_BASE_URL to probe a local server)", details: { rerank } };
    }
    return {
      id, status: "warn",
      message: "SIE is not configured; search_fixes returns SEARCH_UNAVAILABLE because it has no lexical-only fallback. save_fix still stores locally.",
    };
  }
  if (!embed) return { id, status: "fail", message: "SIE_EMBED_MODEL is not set; search_fixes cannot embed queries" };
  let target: URL;
  try {
    target = new URL(base);
  } catch {
    return { id, status: "fail", message: "SIE_BASE_URL must be an absolute http(s) URL" };
  }
  if (target.username || target.password) return { id, status: "fail", message: "SIE_BASE_URL must not embed credentials; use SIE_API_KEY" };
  if (target.protocol !== "http:" && target.protocol !== "https:") return { id, status: "fail", message: "SIE_BASE_URL must use http or https" };
  // Same route the inference client uses to verify a configured model: GET /v1/models/{id}.
  const modelPath = embed.split("/").map(encodeURIComponent).join("/");
  const url = new URL(`v1/models/${modelPath}`, target.href.endsWith("/") ? target.href : `${target.href}/`);
  const result = await probe(url, apiKey ? { authorization: `Bearer ${apiKey}` } : {});
  if ("error" in result) return { id, status: "fail", message: `unreachable within 2s (${result.error})`, details: { embed, rerank } };
  await result.response.body?.cancel();
  const status = result.response.status;
  const details = { embed, rerank };
  if (result.response.ok) return { id, status: "ok", message: `reachable; embed model ${embed}, rerank model ${rerank}`, details };
  if (status === 404) return { id, status: "fail", message: `reachable, but embed model ${embed} was not found`, details };
  if (status === 401 || status === 403) return { id, status: "fail", message: `reachable, but authentication was rejected (HTTP ${status})`, details };
  return { id, status: "fail", message: `reachable, but returned HTTP ${status}`, details };
}

async function checkTeamSync(sync: SyncState): Promise<McpCheck[]> {
  if (sync.state === "unset") {
    return [{ id: "sync:config", status: "ok", message: "team sync not configured; run catizen auth login to connect or keep fix memory local" }];
  }
  if (sync.state === "invalid") return [{ id: "sync:config", status: "fail", message: sync.message }];
  const configMessage = sync.source === "auth-file"
    ? `signed in via catizen auth login${sync.orgSlug ? ` (org: ${sync.orgSlug})` : ""}`
    : "CATIZEN_API_URL and CATIZEN_API_TOKEN are valid";
  const checks: McpCheck[] = [{ id: "sync:config", status: "ok", message: configMessage }];
  const health = await probe(new URL("/healthz", sync.endpoint), {});
  if ("error" in health) {
    checks.push({ id: "sync:healthz", status: "fail", message: `API /healthz unreachable within 2s (${health.error})` });
  } else {
    await health.response.body?.cancel();
    checks.push(health.response.ok
      ? { id: "sync:healthz", status: "ok", message: "API /healthz is reachable" }
      : { id: "sync:healthz", status: "fail", message: `API /healthz returned HTTP ${health.response.status}` });
  }
  const feedUrl = new URL(sync.endpoint);
  feedUrl.searchParams.set("since", "0");
  const feed = await probe(feedUrl, { authorization: `Bearer ${sync.token}` });
  if ("error" in feed) {
    checks.push({ id: "sync:feed", status: "fail", message: `team feed unreachable within 2s (${feed.error})` });
    return checks;
  }
  const { response } = feed;
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    checks.push({ id: "sync:feed", status: "fail", message: `token rejected (HTTP ${response.status}); check CATIZEN_API_TOKEN` });
  } else if (!response.ok) {
    await response.body?.cancel();
    checks.push({ id: "sync:feed", status: "fail", message: `team feed returned HTTP ${response.status}` });
  } else {
    const body: unknown = await response.json().catch(() => undefined);
    const valid = typeof body === "object" && body !== null && Array.isArray((body as { items?: unknown }).items);
    checks.push(valid
      ? { id: "sync:feed", status: "ok", message: "token accepted; team feed is reachable" }
      : { id: "sync:feed", status: "fail", message: "team feed returned an unexpected response" });
  }
  return checks;
}

async function doctorMcp(repo: string, env: NodeJS.ProcessEnv): Promise<McpReport> {
  const root = resolve(repo);
  const info = await stat(root).catch(() => undefined);
  const checks: McpCheck[] = [];
  if (!info?.isDirectory()) {
    checks.push({ id: "repo", status: "fail", message: "repository directory does not exist" });
  } else {
    for (const report of await inspectAgentConfig(root)) {
      const id = `agent:${relative(root, report.path)}`;
      const { state } = report;
      if (state.kind === "ok") {
        checks.push({ id, status: "ok", message: report.optional ? "Catizen hooks installed" : "Catizen configured" });
      } else if (state.kind === "missing") {
        checks.push(report.optional
          ? { id, status: "ok", message: "not installed (optional; add with init --mcp --hooks)" }
          : { id, status: "warn", message: `not configured; run catizen init --mcp --client ${report.client}` });
      } else if (state.kind === "incomplete") {
        checks.push(report.optional
          ? { id, status: "ok", message: "present without Catizen hooks (optional)" }
          : { id, status: "warn", message: "Catizen setting is missing or outdated; run catizen init --mcp" });
      } else {
        checks.push(state.broken
          ? { id, status: "fail", message: state.reason }
          : { id, status: "warn", message: `${state.reason}; left unchanged by init` });
      }
    }
  }

  const sync = fixSyncState(env);
  const localPath = resolve(env.CATIZEN_FIX_DB?.trim() || join(homedir(), ".catizen", "fixes.sqlite3"));
  const databasePath = sync.state === "ready" ? `${localPath}.team-${sync.namespace}` : localPath;
  checks.push(inspectFixDatabase(databasePath, sync.state === "ready"));
  checks.push(await checkSie(env));
  checks.push(...await checkTeamSync(sync));

  const status: Level = checks.some((check) => check.status === "fail") ? "fail"
    : checks.some((check) => check.status === "warn") ? "warn" : "ok";
  return { status, exitCode: status === "fail" ? 1 : 0, repo: root, checks };
}

async function main(args: string[]): Promise<void> {
  if (args.length === 0 || (args[0] !== "auth" && (args.includes("--help") || args.includes("-h")))) {
    console.log(help);
    return;
  }
  if (args.length === 1 && args[0] === "--version") {
    const packageInfo: { version: string } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    console.log(packageInfo.version);
    return;
  }

  const [command, ...rest] = args;
  switch (command) {
    case "auth": {
      await runAuthCommand(rest, process.env);
      return;
    }
    case "mcp": {
      await startMcpServer(rest);
      return;
    }
    case "init": {
      const usage = "Usage: catizen init [--repo <path>] [--force] or catizen init --mcp [--repo <path>] [--client claude|codex|cursor|opencode|all] [--hooks]";
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          repo: { type: "string", default: "." },
          force: { type: "boolean" },
          mcp: { type: "boolean" },
          client: { type: "string" },
          hooks: { type: "boolean" },
          ci: { type: "boolean" },
        },
      });
      if (positionals.length !== 0) throw new Error(usage);
      if (values.ci) {
        console.log(JSON.stringify(await writeCiWorkflow(values.repo, Boolean(values.force))));
        return;
      }
      if (values.mcp) {
        if (values.force) throw new Error(usage);
        const outcome = await initMcpOnboarding(values.repo, parseMcpClient(values.client), { hooks: Boolean(values.hooks) });
        console.log(JSON.stringify(outcome.output));
        const conflicts = outcome.output.files.filter((file) => file.status === "conflict").length;
        if (conflicts) console.error(`${conflicts} existing Catizen setting(s) conflict and were left unchanged; review the reported files`);
        process.exitCode = outcome.exitCode;
        return;
      }
      if (values.client !== undefined || values.hooks) throw new Error(usage);
      console.log(JSON.stringify(await initLock(values.repo, Boolean(values.force))));
      return;
    }
    case "replay": {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true });
      const [evidencePath] = positionals;
      if (!evidencePath || positionals.length !== 1) throw new Error("Usage: catizen replay <evidence.json>");
      const outcome = await replayEvidence(evidencePath);
      console.log(JSON.stringify(outcome.output));
      process.exitCode = outcome.exitCode;
      return;
    }
    case "repair": {
      const { values, positionals } = parseArgs({ args: rest, options: { plan: { type: "string" } } });
      if (!values.plan || positionals.length !== 0) throw new Error("Usage: catizen repair --plan <plan.json>");
      const outcome = await verifyRepairPlan(values.plan);
      console.log(JSON.stringify(outcome.output));
      process.exitCode = outcome.exitCode;
      return;
    }
    case "evolve": {
      const { values, positionals } = parseArgs({ args: rest, options: { plan: { type: "string" } } });
      if (!values.plan || positionals.length !== 0) throw new Error("Usage: catizen evolve --plan <plan.json>");
      const outcome = await evolvePlan(values.plan);
      console.log(JSON.stringify(outcome.output));
      process.exitCode = outcome.exitCode;
      return;
    }
    case "doctor": {
      const { values } = parseArgs({
        args: rest,
        options: { json: { type: "boolean" }, mcp: { type: "boolean" }, repo: { type: "string" } },
      });
      if (values.mcp) {
        const report = await doctorMcp(values.repo ?? ".", process.env);
        if (values.json) console.log(JSON.stringify(report));
        else {
          for (const check of report.checks) console.log(`${check.status.padEnd(4)}  ${check.id}  ${check.message}`);
          console.log(`overall ${report.status}`);
        }
        process.exitCode = report.exitCode;
        return;
      }
      if (values.repo !== undefined) throw new Error("Usage: catizen doctor --mcp [--repo <path>] [--json]");
      const presence = inspectEnvironment();
      const nodeMajor = Number(process.versions.node.split(".")[0]);
      const explicitSie = presence.SIE_BASE_URL || presence.SIE_API_KEY;
      const checks = {
        node: nodeMajor === 24 || nodeMajor === 26,
        git: toolAvailable("git", ["--version"]),
        docker: toolAvailable("docker", ["info", "--format", "{{.ServerVersion}}"]),
        // Explicit SIE_* settings win over the hosted proxy, matching resolveHostedSieEnvironment.
        sieConfigured: explicitSie
          ? presence.SIE_EMBED_MODEL && presence.SIE_EXTRACT_MODEL && presence.SIE_RERANK_MODEL
          : fixSyncState(process.env).state === "ready",
      };
      if (values.json) console.log(JSON.stringify(checks));
      else {
        for (const [name, ok] of Object.entries(checks)) console.log(`${name} ${ok ? "ready" : "unavailable"}`);
      }
      if (!checks.node || !checks.git || !checks.docker) process.exitCode = 2;
      return;
    }
    case "validate": {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true, options: { json: { type: "boolean" } },
      });
      const [path] = positionals;
      if (!path || positionals.length !== 1) throw new Error("Usage: catizen validate <manifest.json>");
      const manifest = parseManifest(JSON.parse(await readFile(path, "utf8")));
      const output = { id: manifest.id, version: manifest.version, digest: digestJson(manifest) };
      console.log(values.json ? JSON.stringify(output) : `${output.id}@${output.version} ${output.digest}`);
      return;
    }
    case "index": {
      const { values } = parseArgs({
        args: rest,
        options: {
          repo: { type: "string", default: "." },
          revision: { type: "string", default: "HEAD" },
          base: { type: "string" },
          json: { type: "boolean" },
        },
      });
      const snapshot = indexRepository({ repoPath: values.repo, revision: values.revision, baseRevision: values.base });
      if (values.json) console.log(JSON.stringify(snapshot));
      else console.log(`${snapshot.commit}  ${snapshot.coverage.indexedFiles} files  ${snapshot.chunks.length} chunks`);
      return;
    }
    case "import": {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true, options: {
          extract: { type: "boolean" }, draft: { type: "boolean" },
        },
      });
      const [reference] = positionals;
      const usage = "Usage: catizen import <github-url> [--extract] [--draft] or import <manifest.json> --draft";
      if (!reference || positionals.length !== 1) throw new Error(usage);
      if (values.draft && !/^https?:\/\//i.test(reference)) {
        if (values.extract) throw new Error(usage);
        console.log(JSON.stringify(draftFromManifest(JSON.parse(await readFile(reference, "utf8")))));
        return;
      }
      const source = values.draft ? undefined : await importSource(reference);
      const inference = values.extract ? await createInferenceClient({ config: loadInferenceConfig() }) : undefined;
      try {
        if (source) {
          console.log(JSON.stringify(inference ? { source, extracted: await extractSourceClaims(source, inference) } : source));
        } else {
          console.log(JSON.stringify(await importDraft(reference, { inference })));
        }
      } finally {
        await inference?.close();
      }
      return;
    }
    case "qualify": {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true, options: { plan: { type: "string" } },
      });
      if (!values.plan || positionals.length !== 1) {
        throw new Error("Usage: catizen qualify <manifest.json> --plan <plan.json>");
      }
      const planPath = resolve(values.plan);
      const manifest = JSON.parse(await readFile(positionals[0]!, "utf8"));
      const reviewedPlan = JSON.parse(await readFile(planPath, "utf8"));
      const qualification = await qualifyManifest(manifest, reviewedPlan, dirname(planPath));
      console.log(JSON.stringify(qualification));
      if (qualification.failure) process.exitCode = 2;
      return;
    }
    case "sync": {
      const { values } = parseArgs({
        args: rest,
        options: {
          registry: { type: "string" },
          key: { type: "string" },
          repo: { type: "string", default: "." },
        },
      });
      if (!values.registry || !values.key) throw new Error("Usage: catizen sync --registry <origin> --key <pem>");
      const result = await syncLocalRegistry(values.repo, values.registry, values.key);
      console.log(JSON.stringify(result));
      if (result.revoked.length || result.unavailable.length) process.exitCode = 2;
      return;
    }
    case "check": {
      const { values } = parseArgs({
        args: rest,
        options: {
          lock: { type: "string" },
          repo: { type: "string", default: "." },
          revision: { type: "string", default: "HEAD" },
          base: { type: "string" },
          changed: { type: "boolean" },
          json: { type: "boolean" },
        },
      });
      if (!values.lock || Boolean(values.changed) !== Boolean(values.base)) {
        throw new Error("Usage: catizen check --lock <path> [--changed --base <ref>]");
      }
      try {
        const lockFile = resolve(values.lock);
        const lock = JSON.parse(await readFile(lockFile, "utf8"));
        const result = await checkRepository({
          repoPath: values.repo, revision: values.revision, baseRevision: values.base, lock, lockDirectory: dirname(lockFile),
        });
        if (values.json) console.log(JSON.stringify(result));
        else for (const entry of result.results) console.log(`${entry.status} ${entry.digest}${entry.reason ? ` ${entry.reason}` : ""}`);
        process.exitCode = result.exitCode;
      } catch (error) {
        if (!values.json) throw error;
        console.log(JSON.stringify({ exitCode: 3, reason: "INVALID_CHECK_INPUT", results: [] }));
        process.exitCode = 3;
      }
      return;
    }
    case "preflight": {
      process.exitCode = await runPreflightCommand(rest);
      return;
    }
    case "discover": {
      process.exitCode = await runDiscoverCommand(rest);
      return;
    }
    case "propagate": {
      process.exitCode = await runPropagateCommand(rest);
      return;
    }
    case "library": {
      process.exitCode = await runLibraryCommand(rest);
      return;
    }
    case "graph": {
      process.exitCode = await runGraphCommand(rest);
      return;
    }
    case "guard": {
      process.exitCode = await runGuardCommand(rest);
      return;
    }
    case "immunity": {
      process.exitCode = await runImmunityCommand(rest);
      return;
    }
    case "protect": {
      const { values } = parseArgs({
        args: rest, options: {
          task: { type: "string" },
          vaccine: { type: "string", multiple: true },
        },
      });
      if (!values.task?.trim() || values.task.length > 2048 || !values.vaccine?.length || values.vaccine.length > 25) {
        throw new Error("Usage: catizen protect --task <text> --vaccine <path>");
      }
      const manifests = await Promise.all(values.vaccine.map(async (path) =>
        parseManifest(JSON.parse(await readFile(path, "utf8")))));
      console.log(JSON.stringify(await planProtection(values.task, manifests)));
      return;
    }
    case "scan": {
      const { values } = parseArgs({
        args: rest,
        options: {
          vaccine: { type: "string" },
          repo: { type: "string", default: "." },
          revision: { type: "string", default: "HEAD" },
          sie: { type: "boolean" },
          json: { type: "boolean" },
          binding: { type: "boolean" },
        },
      });
      if (!values.vaccine) throw new Error("Usage: catizen scan --vaccine <manifest.json>");
      if (values.binding && !values.json) throw new Error("Use --binding with --json to include the binding artifact");
      const manifest = parseManifest(JSON.parse(await readFile(values.vaccine, "utf8")));
      const snapshot = indexRepository({ repoPath: values.repo, revision: values.revision });
      // Hosted proxy settings are used only when no explicit SIE_* configuration is present.
      const config = values.sie ? loadInferenceConfig(resolveHostedSieEnvironment(process.env).env) : undefined;
      const inference = config && await createInferenceClient({ config });
      try {
        const match = await matchVaccineToRepository({ manifest, snapshot, inference });
        const assessment = values.binding ? compileQueueBinding(manifest, snapshot) : planQueueBinding(manifest, snapshot);
        const { applicability } = assessment;
        const output = {
          commit: snapshot.commit,
          vaccineDigest: digestJson(manifest),
          mode: config ? "hybrid" : "lexical",
          ...(config ? { models: { embed: config.models.embed, rerank: config.models.rerank } } : {}),
          coverage: snapshot.coverage,
          applicability,
          applicabilityCitations: assessment.citations,
          ...(values.binding && "binding" in assessment ? { binding: assessment.binding } : {}),
          candidates: match.shortlist.map((candidate) => ({
            id: candidate.id,
            path: candidate.chunk!.path,
            startLine: candidate.chunk!.startLine,
            endLine: candidate.chunk!.endLine,
            contentHash: candidate.chunk!.contentHash,
            rank: candidate.rank,
            lexicalRank: candidate.lexicalRank,
            denseRank: candidate.denseRank,
            rerankRank: candidate.rerankRank,
          })),
        };
        if (values.json) console.log(JSON.stringify(output));
        else {
          console.log(`${output.commit}  ${output.mode}  applicability ${applicability.decision}`);
          for (const candidate of output.candidates) {
            console.log(`${candidate.rank}  ${candidate.path}:${candidate.startLine}-${candidate.endLine}`);
          }
        }
      } finally {
        await inference?.close();
      }
      return;
    }
    default:
      throw new Error("Unknown command. Run catizen --help.");
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Command failed");
  process.exitCode = error instanceof SourceUnavailableError || error instanceof ProviderError ||
    error instanceof RegistrySyncError ? 2 : 3;
}
