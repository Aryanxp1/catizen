import { createHash } from "node:crypto";
import { digestJson, fixEventIdPattern, maxFixSequence } from "@catizen/protocol";
import * as z from "zod/v4";
import { readStoredAuth } from "./auth-store.ts";
import type { FixStore } from "./fix-store.ts";

export {
  DEFAULT_API_URL,
  DEFAULT_WEB_URL,
  deleteStoredAuth,
  readStoredAuth,
  resolveAuthFilePath,
  writeStoredAuth,
  type StoredAuth,
  type StoredAuthOrg,
  type StoredAuthUser,
} from "./auth-store.ts";

export const fixText = (max: number) => z.string().trim().superRefine((value, context) => {
  if (!value.length || value.length > max || !value.isWellFormed() || value.includes("\u0000")) context.addIssue({ code: "custom", message: `Expected 1 to ${max} well-formed characters` });
});
export const fixId = z.string().superRefine((value, context) => {
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) context.addIssue({ code: "custom", message: "Expected a SHA-256 fix id" });
});
export const fixInput = z.strictObject({
  title: fixText(160),
  symptom: fixText(1200),
  context: fixText(600),
  rootCause: fixText(1200).optional(),
  resolution: fixText(2400),
  verification: z.strictObject({ check: fixText(500), outcome: z.literal("passed") }),
});

const wireEventId = z.string().regex(fixEventIdPattern);
export const fixOutcomeId = z.string().toLowerCase().superRefine((value, context) => {
  if (!fixEventIdPattern.test(value)) context.addIssue({ code: "custom", message: "Expected a fix event id" });
});
const eventBase = { eventId: wireEventId, id: fixId };
const eventSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...eventBase, type: z.literal("save"), createdAt: z.iso.datetime(), fix: fixInput }),
  z.strictObject({ ...eventBase, type: z.literal("outcome"), outcome: z.enum(["helped", "failed"]) }),
  z.strictObject({ ...eventBase, type: z.literal("retire"), reason: fixText(500) }),
]);
const transferAggregateSchema = z.array(z.object({ id: fixId, reasons: z.record(z.string().max(40), z.number().int().min(0).max(1_000_000)) })).max(5000);
const cursorSchema = z.string().regex(/^(0|[1-9][0-9]{0,18})$/).pipe(z.string().refine(cursor => BigInt(cursor) <= maxFixSequence));
const ackSchema = z.strictObject({ eventId: wireEventId, sequence: cursorSchema, duplicate: z.boolean() });
const pageSchema = z.strictObject({
  items: z.array(eventSchema).max(500),
  transfers: transferAggregateSchema.optional(),
  nextCursor: cursorSchema,
  hasMore: z.boolean(),
});

async function terminalRejection(response: Response) {
  const codes = response.status === 422 ? ["INVALID_FIX_EVENT", "FIX_DIGEST_MISMATCH"]
    : response.status === 409 ? ["EVENT_CONFLICT"]
    : response.status === 404 ? ["FIX_NOT_FOUND"] : [];
  if (!codes.length) {
    await response.body?.cancel();
    return undefined;
  }
  const body: unknown = await response.json().catch(() => undefined);
  const code = (body as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && codes.includes(code) ? code : undefined;
}

export function configureFixSync(env: NodeJS.ProcessEnv = process.env) {
  let base = env.CATIZEN_API_URL?.trim();
  let token = env.CATIZEN_API_TOKEN?.trim();
  let source: "env" | "auth-file" = "env";
  let orgSlug: string | undefined;
  if (!base && !token) {
    const stored = readStoredAuth(env);
    if (!stored) return undefined;
    base = stored.apiUrl;
    token = stored.token;
    source = "auth-file";
    orgSlug = stored.org?.slug;
  }
  if (!base || !token) throw new Error("Both CATIZEN_API_URL and CATIZEN_API_TOKEN are required");
  const endpoint = new URL("/api/v1/fixes", base);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  const suppliedUrl = new URL(base);
  if (suppliedUrl.username || suppliedUrl.password || (endpoint.protocol !== "https:" && !(loopback && endpoint.protocol === "http:"))) {
    throw new Error("Fix sync requires HTTPS or loopback HTTP, with the token supplied separately");
  }
  const namespace = createHash("sha256").update(endpoint.href).update("\0").update(token).digest("hex").slice(0, 32);
  return { endpoint, token, namespace, source, ...(orgSlug ? { orgSlug } : {}) };
}

export const DEFAULT_HOSTED_SIE_EMBED_MODEL = "Snowflake/snowflake-arctic-embed-l-v2.0";
export const DEFAULT_HOSTED_SIE_RERANK_MODEL = "Qwen/Qwen3-Reranker-0.6B";
export const DEFAULT_HOSTED_SIE_EXTRACT_MODEL = "urchade/gliner_multi-v2.1";

// Explicit SIE_* settings always win. Otherwise, CATIZEN_API_URL/CATIZEN_API_TOKEN or stored CLI auth
// route inference through the authenticated SIE-compatible proxy served by apps/api.
export function resolveHostedSieEnvironment(env: NodeJS.ProcessEnv = process.env): {
  env: NodeJS.ProcessEnv;
  hostedProxy: boolean;
  proxyBaseUrl?: string;
  embedModel?: string;
  rerankModel?: string;
} {
  if (env.SIE_BASE_URL?.trim() || env.SIE_API_KEY?.trim()) {
    return {
      env,
      hostedProxy: false,
      embedModel: env.SIE_EMBED_MODEL?.trim(),
      rerankModel: env.SIE_RERANK_MODEL?.trim(),
    };
  }
  let sync: ReturnType<typeof configureFixSync>;
  try {
    sync = configureFixSync(env);
  } catch {
    // Invalid hosted settings must not crash callers that only need the local SIE path.
    return { env, hostedProxy: false };
  }
  if (!sync) return { env, hostedProxy: false };

  const proxyBaseUrl = new URL("/api/v1/sie", sync.endpoint).href.replace(/\/$/, "");
  const embedModel = env.SIE_EMBED_MODEL?.trim() || DEFAULT_HOSTED_SIE_EMBED_MODEL;
  const rerankDisabled = env.SIE_RERANK_MODEL?.trim().toLowerCase() === "none" || env.CATIZEN_SIE_RERANK === "0";
  const rerankModel = rerankDisabled ? undefined : (env.SIE_RERANK_MODEL?.trim() || DEFAULT_HOSTED_SIE_RERANK_MODEL);
  const extractModel = env.SIE_EXTRACT_MODEL?.trim() || DEFAULT_HOSTED_SIE_EXTRACT_MODEL;
  const hostedEnv: NodeJS.ProcessEnv = {
    ...env,
    SIE_BASE_URL: proxyBaseUrl,
    SIE_API_KEY: sync.token,
    SIE_EMBED_MODEL: embedModel,
    SIE_EXTRACT_MODEL: extractModel,
  };
  // A disabled reranker must not leak an inherited "none" into the overlay.
  if (rerankModel) hostedEnv.SIE_RERANK_MODEL = rerankModel;
  else delete hostedEnv.SIE_RERANK_MODEL;
  return { env: hostedEnv, hostedProxy: true, proxyBaseUrl, embedModel, rerankModel };
}

export function connectFixSync(
  config: NonNullable<ReturnType<typeof configureFixSync>>,
  store: FixStore,
  options: { requestTimeoutMs?: number; exchangeTimeoutMs?: number } = {},
) {
  const closing = new AbortController();
  let queue = Promise.resolve(true);
  let inFlight: Promise<boolean> | undefined;
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(config.endpoint.hostname);
  const requestTimeoutMs = options.requestTimeoutMs ?? (loopback ? 3000 : 8000);
  const exchangeTimeoutMs = options.exchangeTimeoutMs ?? 30_000;

  async function exchange() {
    const exchangeSignal = AbortSignal.any([closing.signal, AbortSignal.timeout(exchangeTimeoutMs)]);
    const requestSignal = () => AbortSignal.any([exchangeSignal, AbortSignal.timeout(requestTimeoutMs)]);
    const headers = { authorization: `Bearer ${config.token}` };
    // shortcut: sync at interaction boundaries in bounded batches, add a background scheduler if large queues need faster convergence.
    let pushedAll = true;
    for (const event of store.pending()) {
      const response = await fetch(config.endpoint, {
        method: "POST", signal: requestSignal(), redirect: "error",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(event),
      });
      if (!response.ok) {
        const code = await terminalRejection(response);
        if (code) {
          store.reject(event.eventId, response.status, code);
          continue;
        }
        pushedAll = false;
        break;
      }
      const ack = ackSchema.parse(await response.json());
      if (ack.eventId !== event.eventId || ack.sequence === "0") return false;
      store.acknowledge(event.eventId);
    }

    // NET-03/04: deliver transfer reports (best effort; they never block the fix feed).
    const transfersUrl = new URL(`${config.endpoint.pathname.replace(/\/$/, "")}/transfers`, config.endpoint);
    for (const report of store.pendingTransfers()) {
      try {
        const response = await fetch(transfersUrl, {
          method: "POST", signal: requestSignal(), redirect: "error",
          headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(report),
        });
        await response.body?.cancel();
        if (response.ok || response.status === 404 || response.status === 422) store.acknowledgeTransfer(report.eventId);
      } catch { break; }
    }

    let cursor = store.cursor();
    const url = new URL(config.endpoint);
    // One request can carry the whole seeded library on a cold start; older servers ignore the limit.
    url.searchParams.set("limit", "500");
    url.searchParams.set("transfers", "1");
    for (let i = 0; i < 10; i++) {
      url.searchParams.set("since", cursor);
      const response = await fetch(url, { headers, signal: requestSignal(), redirect: "error" });
      if (!response.ok) {
        await response.body?.cancel();
        return false;
      }
      const page = pageSchema.parse(await response.json());
      if (page.hasMore && !page.items.length) return false;
      if (BigInt(page.nextCursor) !== BigInt(cursor) + BigInt(page.items.length)) return false;
      if (page.items.some(event => event.type === "save" && digestJson(event.fix) !== event.id)) return false;
      // Another MCP process may already have applied a later page to this database.
      store.applyPage(page.items, page.nextCursor);
      cursor = store.cursor();
      if (!page.hasMore) {
        if (page.transfers) store.applyTransferAggregates(page.transfers);
        return pushedAll && store.pending().length === 0;
      }
    }
    return false;
  }

  return {
    refresh() {
      if (inFlight && store.pending().length === 0) return inFlight;
      const next = queue.then(() => closing.signal.aborted ? false : exchange()).catch(() => false);
      queue = next;
      inFlight = next;
      void next.finally(() => { if (inFlight === next) inFlight = undefined; });
      return next;
    },
    close() { closing.abort(); },
  };
}
