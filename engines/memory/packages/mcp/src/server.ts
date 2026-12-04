import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { fixInstructions, registerFixTools } from "./fix-tools.ts";
import { toolResponse } from "./tool-response.ts";

export const MCP_USAGE = "Usage: catizen mcp [--lean]";

/**
 * Parses `catizen mcp` arguments. `--lean` (or CATIZEN_MCP_PROFILE=lean) registers only the coding-agent tools
 * and returns text-only results; with neither, the default profile is unchanged.
 */
export function parseMcpOptions(argv: readonly string[]): { lean: boolean } {
  let lean = process.env.CATIZEN_MCP_PROFILE === "lean";
  for (const arg of argv) {
    if (arg !== "--lean") throw new Error(MCP_USAGE);
    lean = true;
  }
  return { lean };
}

export async function startMcpServer(argv: readonly string[] = []): Promise<void> {
  const { lean } = parseMcpOptions(argv);
  const paths = z.array(z.string().min(1).max(4096)).max(25)
    .parse(JSON.parse(process.env.CATIZEN_MCP_MANIFESTS ?? "[]"));
  let manifests: Awaited<ReturnType<typeof import("@catizen/protocol").parseManifest>>[] = [];
  let catalog = new Map<string, (typeof manifests)[number]>();
  if (paths.length) {
    const { digestJson, parseManifest } = await import("@catizen/protocol");
    manifests = await Promise.all(paths.map(async (path) => parseManifest(JSON.parse(await readFile(path, "utf8")))));
    catalog = new Map(manifests.map((manifest) => [digestJson(manifest), manifest]));
  }
  const repoPath = process.env.CATIZEN_MCP_REPO;
  const revision = process.env.CATIZEN_MCP_REVISION;
  const approvedPath = process.env.CATIZEN_MCP_LOCK;
  const lockFile = approvedPath ? resolve(approvedPath) : undefined;

  const server = new McpServer({ name: "catizen", version: "0.1.0" }, { instructions: fixInstructions });
  server.server.onclose = registerFixTools(server, { lean });
  const result = (value: object, isError = false) => toolResponse(value, isError, lean);
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  if (paths.length > 0 || Boolean(lockFile) || process.env.CATIZEN_MCP_ALL_TOOLS === "1") server.registerTool("discover_vaccines", {
    description: "Rank locally configured regression vaccines for an ordinary software behavior.",
    inputSchema: z.object({ task: z.string().trim().min(1).max(2048) }),
    annotations: readOnly,
  }, async ({ task }) => {
    const { planProtection } = await import("@catizen/engine/match/corpus");
    return result(await planProtection(task, manifests));
  });

  if (paths.length > 0 || Boolean(lockFile) || process.env.CATIZEN_MCP_ALL_TOOLS === "1") server.registerTool("inspect_vaccine", {
    description: "Read the contract, prerequisites, controls, and provenance for a configured manifest digest.",
    inputSchema: z.object({ digest: z.string().regex(/^sha256:[a-f0-9]{64}$/) }),
    annotations: readOnly,
  }, ({ digest }) => {
    const manifest = catalog.get(digest);
    return manifest ? result({ digest, manifest }) : result({ code: "UNKNOWN_VACCINE" }, true);
  });

  let latest: Record<string, unknown> | undefined;
  let running = false;
  if (paths.length > 0 || Boolean(lockFile) || process.env.CATIZEN_MCP_ALL_TOOLS === "1") server.registerTool("run_approved_checks", {
    description: "Run the operator's preconfigured lock and exact Git revision in local isolated containers.",
    inputSchema: z.object({}).strict(),
    annotations: { destructiveHint: false },
  }, async () => {
    if (!repoPath || !revision || !lockFile || !/^[0-9a-f]{40}$/.test(revision)) {
      return result({ code: "APPROVED_CHECK_NOT_CONFIGURED" }, true);
    }
    if (running) return result({ code: "CHECK_IN_PROGRESS" }, true);
    running = true;
    try {
      const { checkRepository } = await import("@catizen/engine/check");
      latest = await checkRepository({
        repoPath, revision, lock: JSON.parse(await readFile(lockFile, "utf8")), lockDirectory: dirname(lockFile),
      });
      return result(latest);
    } catch {
      return result({ code: "INVALID_CHECK_INPUT", exitCode: 3 }, true);
    } finally {
      running = false;
    }
  });

  if (paths.length > 0 || Boolean(lockFile) || process.env.CATIZEN_MCP_ALL_TOOLS === "1") server.registerTool("read_check_evidence", {
    description: "Read the latest redacted check outcome and output digest in this session.",
    inputSchema: z.object({}).strict(),
    annotations: readOnly,
  }, () => result({ running, latest: latest ?? null }));

  await server.connect(new StdioServerTransport());
  if (!process.env.CATIZEN_FIX_DB && !process.env.CATIZEN_API_URL && !process.env.CATIZEN_API_TOKEN && !process.env.SIE_BASE_URL && !process.env.SIE_API_KEY && process.env.CATIZEN_BUNDLED_COMMUNITY !== "0") {
    void import("./offline-search-tool.ts");
  }
}

if (import.meta.main) await startMcpServer(process.argv.slice(2));
