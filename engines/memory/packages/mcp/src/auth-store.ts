import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_API_URL = "https://catizen-api.onrender.com";
export const DEFAULT_WEB_URL = "https://catizen.local";

export interface StoredAuthOrg {
  id: string;
  slug: string;
  kind: "personal" | "team";
  shareFixesToCommunity: boolean;
  role?: string;
}

export interface StoredAuthUser {
  id?: string;
  email?: string | null;
  displayName?: string | null;
  githubLogin?: string | null;
}

export interface StoredAuth {
  version: 1;
  apiUrl: string;
  webUrl?: string;
  token: string;
  savedAt: string;
  user?: StoredAuthUser;
  org?: StoredAuthOrg;
}

export function resolveAuthFilePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.CATIZEN_NO_AUTH_FILE === "1") return undefined;
  const explicit = env.CATIZEN_AUTH_FILE?.trim();
  if (explicit) return explicit;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return join(xdg, "catizen", "auth.json");
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (home) return join(home, ".config", "catizen", "auth.json");
  return undefined;
}

export function readStoredAuth(env: NodeJS.ProcessEnv = process.env): StoredAuth | undefined {
  const path = resolveAuthFilePath(env);
  if (!path) return undefined;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<StoredAuth>;
    if (!parsed || typeof parsed !== "object") return undefined;
    if (typeof parsed.apiUrl !== "string" || !parsed.apiUrl.trim()) return undefined;
    if (typeof parsed.token !== "string" || !parsed.token.trim()) return undefined;
    return {
      version: 1,
      apiUrl: parsed.apiUrl.trim(),
      ...(typeof parsed.webUrl === "string" && parsed.webUrl.trim() ? { webUrl: parsed.webUrl.trim() } : {}),
      token: parsed.token.trim(),
      savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : new Date().toISOString(),
      ...(parsed.user && typeof parsed.user === "object" ? { user: parsed.user } : {}),
      ...(parsed.org && typeof parsed.org === "object" ? { org: parsed.org } : {}),
    };
  } catch {
    return undefined;
  }
}

export function writeStoredAuth(auth: Omit<StoredAuth, "version" | "savedAt"> & { savedAt?: string }, env: NodeJS.ProcessEnv = process.env): string {
  const path = resolveAuthFilePath(env);
  if (!path) throw new Error("Cannot determine config directory (HOME or XDG_CONFIG_HOME is not set)");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const payload: StoredAuth = {
    version: 1,
    apiUrl: auth.apiUrl.trim(),
    ...(auth.webUrl?.trim() ? { webUrl: auth.webUrl.trim() } : {}),
    token: auth.token.trim(),
    savedAt: auth.savedAt ?? new Date().toISOString(),
    ...(auth.user ? { user: auth.user } : {}),
    ...(auth.org ? { org: auth.org } : {}),
  };
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* Windows does not support POSIX chmod */ }
  return path;
}

export function deleteStoredAuth(env: NodeJS.ProcessEnv = process.env): boolean {
  const path = resolveAuthFilePath(env);
  if (!path) return false;
  try {
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}
