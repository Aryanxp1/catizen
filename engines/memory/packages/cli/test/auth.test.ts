import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { configureFixSync, readStoredAuth, resolveHostedSieEnvironment } from "@catizen/mcp/fix-sync";

const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

async function runCli(args: string[], env: Record<string, string | undefined>): Promise<{ stdout: string; stderr: string; code: number }> {
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...env })) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliEntry, ...args], { env: cleanEnv, timeout: 15_000 });
    return { stdout, stderr, code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", code: typeof e.code === "number" ? e.code : 1 };
  }
}

test("catizen auth login, status, MCP zero-env credential resolution, and logout for Personal and Team orgs", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "catizen-auth-cli-test-"));
  const authFile = join(tempDir, "auth.json");
  let activeScenario: "personal" | "team" = "personal";
  let pollCount = 0;
  let revokedTokens: string[] = [];
  const personalToken = "imn_live_personal_cli_token_123456";
  const teamToken = "imn_live_team_cli_token_789012";

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };

      if (req.method === "POST" && url.pathname === "/api/v1/auth/device/start") {
        pollCount = 0;
        send(201, {
          deviceCode: `dev-${activeScenario}`,
          userCode: activeScenario === "personal" ? "PERS-1234" : "TEAM-5678",
          verificationPath: `/auth/device?code=${activeScenario === "personal" ? "PERS-1234" : "TEAM-5678"}`,
          verificationUrl: `http://127.0.0.1:${port}/auth/device?code=${activeScenario === "personal" ? "PERS-1234" : "TEAM-5678"}`,
          expiresIn: 900,
          interval: 1,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/v1/auth/device/poll") {
        pollCount++;
        if (pollCount === 1) {
          send(202, { status: "pending" });
          return;
        }
        const isPersonal = body.deviceCode === "dev-personal";
        send(200, {
          status: "approved",
          token: isPersonal ? personalToken : teamToken,
          user: { id: "user-1", email: "dev@example.test", displayName: "Dev User" },
          org: isPersonal
            ? { id: "org-personal", slug: "dev-personal", kind: "personal", shareFixesToCommunity: true }
            : { id: "org-team", slug: "acme-team", kind: "team", shareFixesToCommunity: false },
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/v1/auth/whoami") {
        const auth = req.headers.authorization ?? "";
        const token = auth.replace(/^Bearer\s+/, "");
        if (!token || revokedTokens.includes(token)) {
          send(401, { code: "UNAUTHORIZED", message: "revoked" });
          return;
        }
        const isPersonal = token === personalToken;
        send(200, {
          user: { id: "user-1", email: "dev@example.test", displayName: "Dev User" },
          org: isPersonal
            ? { id: "org-personal", slug: "dev-personal", kind: "personal", shareFixesToCommunity: true }
            : { id: "org-team", slug: "acme-team", kind: "team", shareFixesToCommunity: false },
          sieProxyEnabled: true,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/v1/auth/token/revoke-self") {
        const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/, "");
        if (token) revokedTokens.push(token);
        send(200, { ok: true });
        return;
      }

      send(404, { code: "NOT_FOUND" });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const apiUrl = `http://127.0.0.1:${port}`;
  const baseEnv: Record<string, string | undefined> = {
    CATIZEN_AUTH_FILE: authFile,
    CATIZEN_DEVICE_POLL_MS: "50",
    CATIZEN_API_URL: undefined,
    CATIZEN_API_TOKEN: undefined,
    CATIZEN_NO_AUTH_FILE: undefined,
  };

  try {
    // 1. Personal org login: prints sharing ON disclaimer and stores 0600 credentials
    activeScenario = "personal";
    const personalLogin = await runCli(["auth", "login", "--no-browser", "--api-url", apiUrl, "--web-url", apiUrl], baseEnv);
    assert.equal(personalLogin.code, 0, personalLogin.stderr);
    assert.match(personalLogin.stdout, /One-time code: PERS-1234/);
    assert.match(personalLogin.stdout, /Logged in as Dev User \(dev@example\.test\)/);
    assert.match(personalLogin.stdout, /Organization: dev-personal \(Personal\)/);
    assert.match(personalLogin.stdout, /Community sharing is ON by default for personal organizations/);
    assert.ok(!personalLogin.stdout.includes(personalToken), "raw token must never be printed to stdout");

    const fileStats = await stat(authFile);
    assert.equal(fileStats.mode & 0o777, 0o600, "auth.json must have 0600 permissions");

    const stored = readStoredAuth({ CATIZEN_AUTH_FILE: authFile });
    assert.equal(stored?.token, personalToken);
    assert.equal(stored?.org?.kind, "personal");
    assert.equal(stored?.org?.shareFixesToCommunity, true);

    // Zero CATIZEN_API_* env vars: configureFixSync and resolveHostedSieEnvironment pick up auth.json!
    const sync = configureFixSync({ CATIZEN_AUTH_FILE: authFile });
    assert.ok(sync);
    assert.equal(sync.source, "auth-file");
    assert.equal(sync.token, personalToken);
    assert.equal(sync.endpoint.origin, apiUrl);

    const hostedSie = resolveHostedSieEnvironment({ CATIZEN_AUTH_FILE: authFile });
    assert.equal(hostedSie.hostedProxy, true);
    assert.equal(hostedSie.env.SIE_BASE_URL, `${apiUrl}/api/v1/sie`);
    assert.equal(hostedSie.env.SIE_API_KEY, personalToken);

    // 2. Status check works against /api/v1/auth/whoami
    const statusJson = await runCli(["auth", "status", "--json"], baseEnv);
    assert.equal(statusJson.code, 0, statusJson.stderr);
    const parsed = JSON.parse(statusJson.stdout) as { authenticated: boolean; valid: boolean; source: string; org: { slug: string; kind: string; shareFixesToCommunity: boolean } };
    assert.equal(parsed.authenticated, true);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.source, "auth-file");
    assert.equal(parsed.org.slug, "dev-personal");
    assert.equal(parsed.org.shareFixesToCommunity, true);

    // 3. Team org login: prints sharing OFF disclaimer
    activeScenario = "team";
    const teamLogin = await runCli(["auth", "login", "--no-browser", "--api-url", apiUrl, "--web-url", apiUrl], baseEnv);
    assert.equal(teamLogin.code, 0, teamLogin.stderr);
    assert.match(teamLogin.stdout, /Organization: acme-team \(Team\)/);
    assert.match(teamLogin.stdout, /Community sharing is OFF by default for team organizations/);
    assert.match(teamLogin.stdout, /Saved fixes stay private to acme-team/);

    // 4. Logout revokes server token and removes local auth.json
    const logout = await runCli(["auth", "logout"], baseEnv);
    assert.equal(logout.code, 0, logout.stderr);
    assert.deepEqual(revokedTokens, [teamToken]);
    assert.equal(readStoredAuth({ CATIZEN_AUTH_FILE: authFile }), undefined);

    const statusAfterLogout = await runCli(["auth", "status"], baseEnv);
    assert.equal(statusAfterLogout.code, 1);
    assert.match(statusAfterLogout.stdout, /Not logged in/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tempDir, { recursive: true, force: true });
  }
});
