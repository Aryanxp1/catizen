#!/usr/bin/env node
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);

async function runFastCommand(loader: () => Promise<unknown>, exportName: string) {
  try {
    const command = await loader() as Record<string, unknown>;
    process.exitCode = await (command[exportName] as (args: string[]) => Promise<number>)(args.slice(1));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Command failed");
    process.exitCode = 3;
  }
}

if (args.length === 1 && args[0] === "--version") {
  const packageInfo: { version: string } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  console.log(packageInfo.version);
} else if (args[0] === "guard" && !args.includes("--json") && !args.includes("--hook") && !args.includes("--require-signed")) {
  const { values } = parseArgs({ args: args.slice(1), options: {
    repo: { type: "string" }, base: { type: "string" }, all: { type: "boolean" }, "require-signed": { type: "boolean" }, json: { type: "boolean" }, hook: { type: "boolean" },
  } });
  const path = resolve(values.repo ?? ".");
  let repo = path;
  try { repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: path, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || path; } catch { /* not a Git repository */ }
  if (!existsSync(`${repo}/.catizen/immunity.lock.json`)) {
    console.log("No protections in .catizen/immunity.lock.json. Verify a repair with the MCP verify_repair tool to add one.");
  } else {
    await runFastCommand(() => import("./immunity.ts"), "runGuardCommand");
  }
} else if (args[0] === "guard") {
  await runFastCommand(() => import("./immunity.ts"), "runGuardCommand");
} else if (args[0] === "preflight") {
  await runFastCommand(() => import("./immunity.ts"), "runPreflightCommand");
} else if (args[0] === "immunity") {
  await runFastCommand(() => import("./immunity.ts"), "runImmunityCommand");
} else if (args[0] === "mcp") {
  await runFastCommand(() => import("@catizen/mcp/server"), "startMcpServer");
} else if (args[0] === "discover") {
  await runFastCommand(() => import("./discover.ts"), "runDiscoverCommand");
} else if (args[0] === "library") {
  await runFastCommand(() => import("./library.ts"), "runLibraryCommand");
} else if (args[0] === "graph" || args[0] === "propagate") {
  const command = args[0] === "graph" ? "runGraphCommand" : "runPropagateCommand";
  await runFastCommand(() => import("./network.ts"), command);
} else {
  await import("./cli-full.ts");
}
