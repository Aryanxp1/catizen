import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ImmunityEntryV2, LockVerificationResult } from "@catizen/engine";
import {
  createLocalSigningKey, detectRepoLanguage, fixDatabasePath, IMMUNITY_FILE, loadImmunity, loadLocalSigningKey, loadTrustedPublicKeys, localSigningKeyPath,
  repoRelative, runGuard, saveImmunity, saveTrustedPublicKey,
} from "@catizen/mcp/repo-immunity";

async function readStdin(limit = 256 * 1024): Promise<string> {
  if (process.stdin.isTTY) return "";
  let data = "";
  for await (const chunk of process.stdin) {
    data += chunk;
    if (data.length > limit) break;
  }
  return data;
}

function gitRoot(path: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: path, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || path;
  } catch {
    return path;
  }
}

function emitHookContext(event: string, additionalContext: string) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext } }));
}

async function savedFixes() {
  try {
    const [{ configureFixSync }, { openFixStore }] = await Promise.all([
      import("@catizen/mcp/fix-sync"), import("@catizen/mcp/fix-store"),
    ]);
    let namespace: string | undefined;
    try { namespace = configureFixSync()?.namespace; } catch { /* sync misconfiguration does not block local reads */ }
    const path = fixDatabasePath(process.env, namespace);
    if (!existsSync(path)) return [];
    const store = openFixStore(path, Boolean(namespace));
    try { return store.list(); } finally { store.close(); }
  } catch {
    return [];
  }
}

const IMPLEMENTATION = /\b(add|implement|build|create|write|refactor|introduce|support|rewrite|migrate|extend|change|update)\b/i;

/** PRE-01..03: known-failure constraints for an implementation request. */
export async function runPreflightCommand(args: string[]): Promise<number> {
  const { analyzeImplementationRequest } = await import("@catizen/engine");
  const { values } = parseArgs({ args, options: {
    task: { type: "string" }, repo: { type: "string" }, json: { type: "boolean" }, hook: { type: "boolean" },
  } });
  let task = values.task;
  let repo = values.repo;
  if (values.hook) {
    try {
      const payload = JSON.parse(await readStdin()) as { prompt?: unknown; cwd?: unknown };
      task = typeof payload.prompt === "string" ? payload.prompt.slice(0, 2000) : undefined;
      repo ??= typeof payload.cwd === "string" ? payload.cwd : undefined;
    } catch {
      return 0;
    }
    if (!task || !IMPLEMENTATION.test(task)) return 0;
  }
  if (!task?.trim()) throw new Error("Usage: catizen preflight --task <text> [--repo <path>] [--json]");
  const root = gitRoot(resolve(repo ?? "."));
  let protections: ImmunityEntryV2[] = [];
  try { protections = loadImmunity(root).vaccines.filter(entry => entry.check && entry.state !== "rejected"); } catch { /* optional */ }
  const fixes = await savedFixes();
  const known = new Set(fixes.map(fix => fix.id));
  const lockCandidates = protections.filter(entry => !entry.fixId || !known.has(entry.fixId)).map(entry => ({
    id: entry.digest, title: entry.title ?? "Repository protection", symptom: entry.title ?? "", context: entry.family ?? "",
    resolution: `Keep the protected behavior passing (${entry.title ?? entry.digest.slice(0, 19)}).`,
    verification: { check: entry.check!.command.join(" ") },
  }));
  const language = detectRepoLanguage(root);
  const boostIds = new Set(protections.flatMap(entry => [entry.digest, ...(entry.fixId ? [entry.fixId] : [])]));
  const analysis = analyzeImplementationRequest(task, [...fixes, ...lockCandidates], { boostIds, ...(language ? { language } : {}) });
  if (values.hook) {
    if (analysis.promptInjection) emitHookContext("UserPromptSubmit", `${analysis.promptInjection}\nRun \`catizen guard\` (or the MCP check_protected_changes tool) after editing.`);
    return 0;
  }
  if (values.json) console.log(JSON.stringify({ status: analysis.matched.length ? "CONSTRAINTS" : "NO_KNOWN_RISKS", ...analysis }));
  else console.log(analysis.promptInjection || "No known failure constraints apply to this request.");
  return 0;
}

/** PRE-04..06: independently re-run protections. Hook mode is advisory and always exits 0. */
export async function runGuardCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: {
    repo: { type: "string" }, base: { type: "string" }, all: { type: "boolean" }, "require-signed": { type: "boolean" }, json: { type: "boolean" }, hook: { type: "boolean" },
  } });
  if (values.hook) {
    try {
      const payload = JSON.parse(await readStdin()) as { cwd?: unknown; tool_input?: { file_path?: unknown } };
      const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
      const root = gitRoot(resolve(cwd));
      if (!existsSync(join(root, IMMUNITY_FILE))) return 0;
      const file = payload.tool_input?.file_path;
      if (typeof file !== "string") return 0;
      const rel = repoRelative(root, relative(root, resolve(cwd, file)));
      const lock = loadImmunity(root);
      const digests = lock.vaccines.filter(entry => entry.watchPaths.includes(rel)).map(entry => entry.digest);
      if (!digests.length) return 0;
      const result = await runGuard({ repo: root, changedPaths: [rel], digests, timeoutMs: 60_000 });
      const failed = result.results.filter(item => item.status === "FAIL" || item.status === "INCONCLUSIVE");
      if (failed.length) {
        const lines = failed.map(item => `- ${item.status} ${item.title ?? item.digest.slice(0, 19)}${item.reason ? ` (${item.reason})` : ""}`);
        emitHookContext("PostToolUse", [`Catizen: editing ${rel} broke protected behavior. Restore it before continuing:`, ...lines].join("\n").slice(0, 900));
      }
    } catch { /* hooks never block the agent */ }
    return 0;
  }
  const root = gitRoot(resolve(values.repo ?? "."));
  const result = await runGuard({ repo: root, ...(values.base ? { base: values.base } : {}), ...(values.all ? { all: true } : {}), ...(values["require-signed"] ? { requireSigned: true } : {}) });
  if (values.json) console.log(JSON.stringify(result));
  else if ("reason" in result && result.reason) console.error(result.reason);
  else if (!result.results.length) console.log(`No protections in ${IMMUNITY_FILE}. Verify a repair with the MCP verify_repair tool to add one.`);
  else for (const item of result.results) console.log(`${item.status.padEnd(12)} ${item.title ?? item.digest}${item.reason ? `  ${item.reason}` : ""}`);
  return result.exitCode;
}

/** Stable, credential-free repository identity used for cross-device immunity sync (MEM-06). */
export async function repositoryKey(root: string): Promise<string> {
  let remote = "";
  try {
    remote = execFileSync("git", ["config", "--get", "remote.origin.url"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { /* no remote */ }
  if (!remote) throw new Error("Immunity sync needs a git remote named origin to identify the repository");
  const normalized = remote.replace(/^[a-z+]+:\/\/(?:[^@/]+@)?/i, "").replace(/^[^@]+@/, "").replace(":", "/").replace(/\.git$/, "").toLowerCase();
  const { digestJson } = await import("@catizen/protocol");
  return digestJson({ repository: normalized }).slice(7, 39);
}

function newerEvidence(a: ImmunityEntryV2 | undefined, b: ImmunityEntryV2) {
  const at = (entry: ImmunityEntryV2 | undefined) => Date.parse(entry?.cachedEvidence?.verifiedAt ?? entry?.history?.at(-1)?.at ?? "") || 0;
  return at(b) > at(a);
}

export async function runImmunityCommand(args: string[]): Promise<number> {
  const [action, ...rest] = args;
  const { values } = parseArgs({ args: rest, allowPositionals: true, options: { repo: { type: "string" }, json: { type: "boolean" }, trust: { type: "boolean" }, "require-signed": { type: "boolean" }, "no-create": { type: "boolean" } } });
  const root = gitRoot(resolve(values.repo ?? "."));
  if (action === "keygen") {
    const keys = createLocalSigningKey();
    if (values.trust) saveTrustedPublicKey(root, keys.publicKey);
    const result = { keyId: keys.keyId, publicKey: keys.publicKey, path: localSigningKeyPath(), trusted: Boolean(values.trust) };
    console.log(values.json ? JSON.stringify(result) : `Signing key ${keys.keyId} is stored at ${result.path}${values.trust ? " and trusted by this repository" : ""}.`);
    return 0;
  }
  if (action === "sign") {
    const key = values["no-create"] ? loadLocalSigningKey() : createLocalSigningKey();
    if (!key) throw new Error("No local signing key exists; run `catizen immunity keygen` first or omit --no-create");
    const lock = loadImmunity(root);
    saveImmunity(root, lock, { sign: true });
    const signed = loadImmunity(root);
    const result = { status: "signed", keyId: signed.signature?.keyId ?? key.keyId, signedAt: signed.signature?.signedAt };
    console.log(values.json ? JSON.stringify(result) : `Signed ${IMMUNITY_FILE} with ${result.keyId}.`);
    return 0;
  }
  if (action === "verify") {
    const { verifyImmunityLockSignature } = await import("@catizen/engine");
    const lock = loadImmunity(root);
    const trustedPublicKeys = loadTrustedPublicKeys(root);
    const result = verifyImmunityLockSignature(lock, { ...(trustedPublicKeys ? { trustedPublicKeys } : {}) });
    const status: LockVerificationResult | { status: "invalid"; reason: string } =
      result.status === "unsigned" && values["require-signed"] ? { status: "invalid", reason: "LOCK_UNSIGNED" } : result;
    if (values.json) console.log(JSON.stringify(status));
    else if (status.status === "valid") console.log(`Valid ${status.keyId} signature (${status.signedAt}).`);
    else if (status.status === "unsigned") console.log(`Unsigned ${IMMUNITY_FILE}.`);
    else console.error(`${status.reason.startsWith("LOCK_") ? status.reason : `LOCK_SIGNATURE_INVALID: ${status.reason}`}`);
    return status.status === "invalid" ? 3 : 0;
  }
  if (action === "list") {
    const lock = loadImmunity(root);
    if (values.json) console.log(JSON.stringify(lock));
    else if (!lock.vaccines.length) console.log("No protections recorded.");
    else for (const entry of lock.vaccines) console.log(`${entry.state.padEnd(10)} ${entry.title ?? entry.digest}  watches ${entry.watchPaths.join(", ")}`);
    return 0;
  }
  if (action === "approve" || action === "reject") {
    const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: { repo: { type: "string" }, json: { type: "boolean" } } });
    const lock = loadImmunity(root);
    const entry = lock.vaccines.find(item => positionals.includes(item.digest) || (item.fixId && positionals.includes(item.fixId)));
    if (!entry) throw new Error(`Usage: catizen immunity ${action} <digest> [--repo <path>]`);
    if (action === "approve") {
      if (!entry.check) throw new Error("This entry has no executable check");
      console.error(`Approving command: ${JSON.stringify(entry.check.command)}`);
      entry.state = "applicable";
    } else {
      entry.state = "rejected";
    }
    delete entry.cachedEvidence;
    saveImmunity(root, lock);
    console.log(values.json ? JSON.stringify({ digest: entry.digest, state: entry.state }) : `${entry.digest} is now ${entry.state}.`);
    return 0;
  }
  if (action !== "push" && action !== "pull") throw new Error("Usage: catizen immunity keygen|sign|verify|list|push|pull|approve|reject [--repo <path>] [--json]");
  const { configureFixSync } = await import("@catizen/mcp/fix-sync");
  const sync = configureFixSync();
  if (!sync) throw new Error("Immunity sync requires `catizen auth login` or CATIZEN_API_URL/CATIZEN_API_TOKEN");
  const url = new URL(`/api/v1/immunity/${await repositoryKey(root)}`, sync.endpoint);
  const headers = { authorization: `Bearer ${sync.token}`, "content-type": "application/json" };
  const local = loadImmunity(root);
  if (action === "push") {
    const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ entries: local.vaccines }), signal: AbortSignal.timeout(15_000) });
    const body = await response.json().catch(() => ({})) as { accepted?: number; code?: string };
    if (!response.ok) throw new Error(`Immunity push failed: ${body.code ?? response.status}`);
    console.log(values.json ? JSON.stringify(body) : `Pushed ${local.vaccines.length} protection(s); ${body.accepted ?? 0} newer than the shared state.`);
    return 0;
  }
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  const body = await response.json().catch(() => ({})) as { entries?: ImmunityEntryV2[]; code?: string };
  if (!response.ok || !Array.isArray(body.entries)) throw new Error(`Immunity pull failed: ${body.code ?? response.status}`);
  let merged = 0;
  let needsApproval = 0;
  for (const remote of body.entries) {
    try {
      remote.watchPaths = remote.watchPaths.map(path => repoRelative(root, path));
      if (remote.check) remote.check.testPaths = remote.check.testPaths.map(path => repoRelative(root, path));
    } catch {
      continue; // never accept paths that escape the repository
    }
    const index = local.vaccines.findIndex(entry => entry.digest === remote.digest);
    const current = index === -1 ? undefined : local.vaccines[index];
    if (current && !newerEvidence(current, remote)) continue;
    // A teammate's command never runs here until a local reviewer approves it (`catizen immunity approve`).
    const sameCommand = current?.check && remote.check && JSON.stringify(current.check.command) === JSON.stringify(remote.check.command) &&
      current.state !== "unresolved";
    if (remote.check && !sameCommand) { remote.state = "unresolved"; delete remote.cachedEvidence; needsApproval++; }
    if (index === -1) local.vaccines.push(remote); else local.vaccines[index] = remote;
    merged++;
  }
  // Evidence is content-addressed: pulled PASS results only count where local sources and environment match.
  saveImmunity(root, local);
  console.log(values.json ? JSON.stringify({ pulled: body.entries.length, merged, needsApproval })
    : `Pulled ${body.entries.length} protection(s); merged ${merged}${needsApproval ? `; ${needsApproval} new command(s) await \`catizen immunity approve <digest>\`` : ""}.`);
  return 0;
}

const WORKFLOW = `name: Catizen guard

on:
  pull_request:
  push:
    branches: [main]
  schedule:
    - cron: "17 6 * * 1"

permissions:
  contents: read

jobs:
  immunity:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - name: Install dependencies
        run: npm ci --ignore-scripts || npm install --ignore-scripts
      # Re-runs every protection in .catizen/immunity.lock.json whose sources or environment changed.
      # Exit codes: 0 pass, 1 protected behavior regressed, 2 required check inconclusive, 3 invalid lock.
      # Make "Catizen guard / immunity" a required status check in branch protection to block merges.
      - name: Run Catizen guard
        if: github.event_name != 'schedule'
        run: npx --yes catizen@latest guard --json
      # Weekly propagation: match newly published fixes to this repository and re-run what they touch.
      # Needs CATIZEN_API_URL and a read-scoped CATIZEN_API_TOKEN secret, plus \`catizen propagate --enable\`.
      - name: Propagate new immunity
        if: github.event_name == 'schedule'
        env:
          CATIZEN_API_URL: \${{ secrets.CATIZEN_API_URL }}
          CATIZEN_API_TOKEN: \${{ secrets.CATIZEN_API_TOKEN }}
        run: npx --yes catizen@latest propagate --run --json
`;

/** PRE-06: writes a least-privilege GitHub Actions gate for `catizen guard`. */
export async function writeCiWorkflow(repo: string, force: boolean) {
  const path = join(resolve(repo), ".github", "workflows", "catizen-guard.yml");
  if (existsSync(path) && !force) {
    const unchanged = readFileSync(path, "utf8") === WORKFLOW;
    return { path, status: unchanged ? "unchanged" : "conflict", ...(unchanged ? {} : { hint: "Re-run with --force to overwrite" }) };
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, WORKFLOW);
  return { path, status: "created", next: "Enable 'Catizen guard / immunity' as a required status check in branch protection." };
}
