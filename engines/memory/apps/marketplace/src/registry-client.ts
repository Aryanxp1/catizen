// Server-side client for the registry API. The organization token is read once from the environment,
// sent only in the Authorization header of server-to-server requests, and never rendered, logged or echoed.
const apiBase = process.env.CATIZEN_API_URL ?? "http://127.0.0.1:4100";
const rawToken = (process.env.CATIZEN_MARKETPLACE_API_TOKEN ?? "").trim();
if (rawToken && !/^\S{16,512}$/.test(rawToken)) {
  throw new Error("CATIZEN_MARKETPLACE_API_TOKEN must be 16 to 512 characters without whitespace");
}
const apiToken: string | undefined = rawToken || undefined;

const baseUrl = new URL(apiBase);
if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
  throw new Error("CATIZEN_API_URL must use HTTP or HTTPS");
}

export const digestPattern = /^sha256:[a-f0-9]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const isUuid = (value: unknown): value is string => typeof value === "string" && uuidPattern.test(value);
export const hasApiToken = (): boolean => apiToken !== undefined;

export class RegistryError extends Error {
  readonly status: number;

  constructor(status: number) {
    super("Registry request failed");
    this.name = "RegistryError";
    this.status = status;
  }
}

export type RegistryResult<T> = { status: number; data: T };

function apiUrl(path: string): URL {
  return new URL(path, baseUrl);
}

/**
 * GET a registry path. Only 2xx and 410 bodies are returned; every other status becomes a RegistryError
 * carrying just the numeric status, so no upstream body or message can reach a page.
 */
export async function registryGet<T>(path: string, options: { authenticated?: boolean } = {}): Promise<RegistryResult<T>> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.authenticated) {
    if (!apiToken) throw new Error("No organization API token is configured");
    headers.authorization = `Bearer ${apiToken}`;
  }
  const response = await fetch(apiUrl(path), { headers, redirect: "error", signal: AbortSignal.timeout(8000) });
  if (!response.ok && response.status !== 410) {
    await response.body?.cancel();
    throw new RegistryError(response.status);
  }
  try {
    return { status: response.status, data: await response.json() as T };
  } catch {
    throw new RegistryError(502);
  }
}

export type ApiErrorBody = { code?: string; message?: string };
export type ApiResponse<T> = { status: number; ok: boolean; data: T | ApiErrorBody };

/**
 * Calls the registry API on behalf of a browser session. Error statuses are returned, not thrown, so pages can show
 * inline messages. Only network failure or timeout throws (RegistryError 503). Session tokens travel in a header only.
 */
export async function apiRequest<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: { sessionToken?: string; body?: unknown } = {},
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.sessionToken) headers["x-catizen-session"] = options.sessionToken;
  let payload: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(apiUrl(path), { method, headers, body: payload, redirect: "error", signal: AbortSignal.timeout(8000) });
  } catch {
    throw new RegistryError(503);
  }
  try {
    const data = await response.json() as T | ApiErrorBody;
    return { status: response.status, ok: response.ok, data };
  } catch {
    // A body that is not JSON is an API fault. It is reported as a failed call with a fixed message, never echoed.
    return { status: response.status, ok: false, data: { code: "INVALID_RESPONSE", message: "The API returned an unreadable response" } };
  }
}

/** Public base URL of the API, for copy-paste commands shown to users. Trailing slash removed. */
export function publicApiUrl(): string {
  return (process.env.CATIZEN_MARKETPLACE_API_PUBLIC_URL || process.env.CATIZEN_API_URL || "http://127.0.0.1:4100").replace(/\/$/, "");
}
