import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  DEFAULT_API_URL,
  DEFAULT_WEB_URL,
  configureFixSync,
  deleteStoredAuth,
  readStoredAuth,
  resolveAuthFilePath,
  writeStoredAuth,
  type StoredAuthOrg,
  type StoredAuthUser,
} from "@catizen/mcp/fix-sync";

function validateOrigin(raw: string, label: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} must be an absolute http(s) URL`);
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
    throw new Error(`${label} must use HTTPS (or HTTP on localhost)`);
  }
  return url.origin;
}

function openBrowser(url: string): boolean {
  try {
    let command: string;
    let args: string[];
    if (process.platform === "darwin") {
      command = "open";
      args = [url];
    } else if (process.platform === "win32") {
      command = "cmd";
      args = ["/c", "start", "", url];
    } else {
      command = "xdg-open";
      args = [url];
    }
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function fetchJson<T>(url: string, init: RequestInit): Promise<{ status: number; ok: boolean; data: T | undefined }> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  const text = await response.text();
  let data: T | undefined;
  try { data = text ? JSON.parse(text) as T : undefined; } catch { data = undefined; }
  return { status: response.status, ok: response.ok, data };
}

function formatUserLabel(user?: StoredAuthUser): string {
  if (!user) return "authenticated user";
  const name = user.displayName || user.githubLogin || user.email || "authenticated user";
  if (user.email && user.email !== name) return `${name} (${user.email})`;
  return name;
}

function printSharingDisclaimer(org: StoredAuthOrg, webUrl: string) {
  const accountUrl = `${webUrl.replace(/\/$/, "")}/account`;
  if (org.shareFixesToCommunity) {
    console.log("");
    console.log("Note: Community sharing is ON by default for personal organizations.");
    console.log("Verified bug fixes you save are anonymized (secrets and PII stripped) and shared");
    console.log("with the public Catizen library. Switch to a Team organization or turn sharing");
    console.log(`off anytime in Account settings (${accountUrl}).`);
  } else {
    console.log("");
    console.log("Note: Community sharing is OFF by default for team organizations.");
    console.log(`Saved fixes stay private to ${org.slug}. You can adjust this anytime at ${accountUrl}.`);
  }
}

export async function runAuthCommand(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const subcommand = args[0];
  const rest = args.slice(1);

  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    console.log(`Usage: catizen auth <command> [options]

  login [--no-browser] [--api-url <url>] [--web-url <url>]
                            Sign in via your browser, choose an organization, and save credentials locally
  status [--json]           Show the currently signed-in account, organization, and sharing policy
  logout                    Revoke the saved CLI session and remove local credentials`);
    return;
  }

  if (subcommand === "login") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "api-url": { type: "string" },
        "web-url": { type: "string" },
        "no-browser": { type: "boolean" },
      },
    });
    const apiUrl = validateOrigin(values["api-url"] || env.CATIZEN_API_URL || DEFAULT_API_URL, "API URL");
    const explicitWeb = values["web-url"] || env.CATIZEN_WEB_URL;
    const clientLabel = `CLI (${hostname().slice(0, 60) || "local"})`;

    const started = await fetchJson<{
      deviceCode?: string;
      userCode?: string;
      verificationPath?: string;
      verificationUrl?: string;
      expiresIn?: number;
      interval?: number;
      message?: string;
    }>(`${apiUrl}/api/v1/auth/device/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientLabel }),
    });
    if (!started.ok || !started.data?.deviceCode || !started.data?.userCode) {
      throw new Error(started.data?.message || `Failed to start browser login (HTTP ${started.status})`);
    }
    const { deviceCode, userCode } = started.data;
    const verificationPath = started.data.verificationPath || `/auth/device?code=${encodeURIComponent(userCode)}`;
    const webUrl = explicitWeb
      ? validateOrigin(explicitWeb, "Web URL")
      : (started.data.verificationUrl ? new URL(started.data.verificationUrl).origin : DEFAULT_WEB_URL);
    const verificationUrl = explicitWeb
      ? `${webUrl}${verificationPath}`
      : (started.data.verificationUrl || `${webUrl}${verificationPath}`);
    const intervalMs = Math.max(500, Math.min(10_000, Number(env.CATIZEN_DEVICE_POLL_MS) || ((started.data.interval ?? 2) * 1000)));
    const deadline = Date.now() + (started.data.expiresIn ?? 900) * 1000;

    console.log(`One-time code: ${userCode}`);
    if (!values["no-browser"] && env.CATIZEN_NO_BROWSER !== "1") {
      console.log(`Opening ${verificationUrl} in your browser...`);
      openBrowser(verificationUrl);
    } else {
      console.log(`Open this URL in your browser: ${verificationUrl}`);
    }
    console.log("Sign in (or sign up) and select the organization to connect. Waiting for approval...");

    while (Date.now() < deadline) {
      await delay(intervalMs);
      const polled = await fetchJson<{
        status?: string;
        token?: string;
        user?: StoredAuthUser;
        org?: StoredAuthOrg;
        code?: string;
        message?: string;
      }>(`${apiUrl}/api/v1/auth/device/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceCode }),
      });
      if (polled.status === 202 || polled.data?.status === "pending") continue;
      if (polled.ok && polled.data?.status === "approved" && polled.data.token && polled.data.org) {
        const savedPath = writeStoredAuth({
          apiUrl,
          webUrl,
          token: polled.data.token,
          user: polled.data.user,
          org: polled.data.org,
        }, env);
        const kindLabel = polled.data.org.kind === "personal" ? "Personal" : "Team";
        console.log("");
        console.log(`✓ Logged in as ${formatUserLabel(polled.data.user)}`);
        console.log(`✓ Organization: ${polled.data.org.slug} (${kindLabel})`);
        console.log(`✓ Credentials saved to ${savedPath}`);
        printSharingDisclaimer(polled.data.org, webUrl);
        console.log("");
        console.log("Next step: run `catizen init --mcp --hooks` in your project.");
        return;
      }
      throw new Error(polled.data?.message || `Sign-in failed (HTTP ${polled.status})`);
    }
    throw new Error("Sign-in timed out. Run `catizen auth login` to try again.");
  }

  if (subcommand === "status") {
    const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
    let sync: ReturnType<typeof configureFixSync>;
    try {
      sync = configureFixSync(env);
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : "Invalid Catizen credentials");
    }
    if (!sync) {
      if (values.json) console.log(JSON.stringify({ authenticated: false }));
      else console.log("Not logged in. Run `catizen auth login` to connect your browser account.");
      process.exitCode = 1;
      return;
    }
    const stored = sync.source === "auth-file" ? readStoredAuth(env) : undefined;
    const apiOrigin = sync.endpoint.origin;
    let live: { user?: StoredAuthUser; org?: StoredAuthOrg; sieProxyEnabled?: boolean } | undefined;
    let reachable = false;
    let statusCode: number | undefined;
    try {
      const reply = await fetchJson<{ user?: StoredAuthUser; org?: StoredAuthOrg; sieProxyEnabled?: boolean }>(
        `${apiOrigin}/api/v1/auth/whoami`,
        { method: "GET", headers: { authorization: `Bearer ${sync.token}` } },
      );
      statusCode = reply.status;
      if (reply.ok && reply.data) {
        reachable = true;
        live = reply.data;
      }
    } catch {
      reachable = false;
    }
    const user = live?.user ?? stored?.user;
    const org = live?.org ?? stored?.org;
    const payload = {
      authenticated: reachable || statusCode === undefined,
      valid: reachable,
      source: sync.source,
      authFile: sync.source === "auth-file" ? resolveAuthFilePath(env) : undefined,
      apiUrl: apiOrigin,
      ...(user ? { user } : {}),
      ...(org ? { org } : {}),
      ...(live?.sieProxyEnabled !== undefined ? { sieProxyEnabled: live.sieProxyEnabled } : {}),
      ...(statusCode && !reachable ? { httpStatus: statusCode } : {}),
    };
    if (values.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else if (!reachable && (statusCode === 401 || statusCode === 403)) {
      console.log(`Session rejected by ${apiOrigin} (HTTP ${statusCode}). Run \`catizen auth login\` to sign in again.`);
    } else {
      console.log(`Logged in (${sync.source === "auth-file" ? "browser login" : "environment variables"})`);
      console.log(`  API:          ${apiOrigin}`);
      if (user) console.log(`  Account:      ${formatUserLabel(user)}`);
      if (org) {
        console.log(`  Organization: ${org.slug} (${org.kind === "personal" ? "Personal" : "Team"})`);
        console.log(`  Sharing:      ${org.shareFixesToCommunity ? "ON (anonymized fixes shared with community)" : "OFF (private to organization)"}`);
      }
      if (!reachable) console.log("  Status:       API unreachable right now (showing cached local info)");
    }
    if (!reachable && (statusCode === 401 || statusCode === 403)) process.exitCode = 1;
    return;
  }

  if (subcommand === "logout") {
    const stored = readStoredAuth(env);
    if (!stored) {
      console.log("Not logged in (no local credentials found).");
      return;
    }
    try {
      await fetch(`${stored.apiUrl.replace(/\/$/, "")}/api/v1/auth/token/revoke-self`, {
        method: "POST",
        headers: { authorization: `Bearer ${stored.token}` },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Always remove local credentials even when offline.
    }
    deleteStoredAuth(env);
    console.log("Logged out and removed local Catizen credentials.");
    return;
  }

  throw new Error(`Unknown auth subcommand: ${subcommand}. Run \`catizen auth --help\`.`);
}
