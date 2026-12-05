import type { Pool } from "pg";
import { canonicalJson, digestJson, fixEventIdPattern, maxFixSequence } from "@catizen/protocol";

// Functional-bug fix memory. The server stores validated events as an append-only,
// per-organization feed. Clients own embeddings, ranking, and local projections.
export const fixFeedPageSize = 100;
const maxEventBytes = 64 * 1024;
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const sequencePattern = /^(0|[1-9][0-9]{0,18})$/;

export class FixSyncError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type FixContent = {
  title: string;
  symptom: string;
  context: string;
  rootCause?: string;
  resolution: string;
  verification: { check: string; outcome: "passed" };
};

// NET-04: a rejected transfer is not a defect in the fix; it records why it did not apply here.
export const transferRejections = ["missing_prerequisite", "architectural_exception", "adapter_weakness", "environment_mismatch"] as const;
export type TransferRejection = typeof transferRejections[number];
export const maxFixFeedPageSize = 500;

export type FixEvent =
  | { eventId: string; type: "save"; fix: FixContent; id: string; createdAt: string }
  | { eventId: string; type: "outcome"; id: string; outcome: "helped" | "failed" }
  | { eventId: string; type: "retire"; id: string; reason: string };

function invalid(message: string): never {
  throw new FixSyncError(422, "INVALID_FIX_EVENT", message);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(`${label} must be a JSON object`);
  return value as Record<string, unknown>;
}

function exactFields(value: Record<string, unknown>, label: string, required: readonly string[], optional: readonly string[] = []) {
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) invalid(`${label} contains an unsupported field`);
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) invalid(`${label} is missing ${key}`);
  }
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim() || value.length > max ||
      !value.isWellFormed() || value.includes("\u0000")) {
    invalid(`${label} must be 1 to ${max} characters of well-formed text`);
  }
  return value;
}

function fixId(value: unknown): string {
  if (typeof value !== "string" || !digestPattern.test(value)) invalid("id must be a sha256 digest");
  return value;
}

function timestamp(value: unknown): string {
  if (typeof value !== "string" || value.length > 40 || !timestampPattern.test(value) || !Number.isFinite(Date.parse(value))) {
    invalid("createdAt must be an ISO 8601 timestamp with a timezone");
  }
  return new Date(value).toISOString();
}

function parseFix(input: unknown): FixContent {
  const fix = record(input, "fix");
  exactFields(fix, "fix", ["title", "symptom", "context", "resolution", "verification"], ["rootCause"]);
  const verification = record(fix.verification, "verification");
  exactFields(verification, "verification", ["check", "outcome"]);
  if (verification.outcome !== "passed") invalid("verification.outcome must be passed");
  return {
    title: text(fix.title, "title", 160),
    symptom: text(fix.symptom, "symptom", 1200),
    context: text(fix.context, "context", 600),
    ...(Object.hasOwn(fix, "rootCause") ? { rootCause: text(fix.rootCause, "rootCause", 1200) } : {}),
    resolution: text(fix.resolution, "resolution", 2400),
    verification: { check: text(verification.check, "verification.check", 500), outcome: "passed" },
  };
}

// Validates a request body into a sanitized event. Unknown keys are rejected at every level,
// and copies are rebuilt from allow-listed fields so nothing unvalidated reaches storage.
export function parseFixEvent(input: unknown): FixEvent {
  const event = record(input, "Event");
  if (typeof event.eventId !== "string" || !fixEventIdPattern.test(event.eventId)) invalid("eventId must be a lowercase UUID");
  const eventId = event.eventId;
  let parsed: FixEvent;
  switch (event.type) {
    case "save": {
      exactFields(event, "Save event", ["eventId", "type", "fix", "id", "createdAt"]);
      const fix = parseFix(event.fix);
      const id = fixId(event.id);
      if (digestJson(fix) !== id) throw new FixSyncError(422, "FIX_DIGEST_MISMATCH", "id must equal the digest of fix");
      parsed = { eventId, type: "save", fix, id, createdAt: timestamp(event.createdAt) };
      break;
    }
    case "outcome": {
      exactFields(event, "Outcome event", ["eventId", "type", "id", "outcome"]);
      const outcome = event.outcome;
      if (outcome !== "helped" && outcome !== "failed") invalid("outcome must be helped or failed");
      parsed = { eventId, type: "outcome", id: fixId(event.id), outcome };
      break;
    }
    case "retire": {
      exactFields(event, "Retire event", ["eventId", "type", "id", "reason"]);
      parsed = { eventId, type: "retire", id: fixId(event.id), reason: text(event.reason, "reason", 500) };
      break;
    }
    default:
      invalid("type must be save, outcome, or retire");
  }
  if (Buffer.byteLength(canonicalJson(parsed), "utf8") > maxEventBytes) invalid("Fix event exceeds 64 KiB");
  return parsed;
}

export function parseFixCursor(value: string | null): string {
  const cursor = value ?? "0";
  if (!sequencePattern.test(cursor) || BigInt(cursor) > maxFixSequence) {
    throw new FixSyncError(422, "INVALID_CURSOR", "since must be a decimal sequence number");
  }
  return cursor;
}

// Appends one event inside a transaction. The per-organization cursor row is locked until
// commit, so sequence numbers are assigned in commit order and committed rows never leave holes.
export async function appendFixEvent(db: Pool, orgId: string, userId: string, event: FixEvent): Promise<{ sequence: string; duplicate: boolean }> {
  const payloadDigest = digestJson(event);
  const payload = canonicalJson(event);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const member = await client.query("SELECT 1 FROM catizen.memberships WHERE org_id=$1 AND user_id=$2", [orgId, userId]);
    if (!member.rowCount) throw new FixSyncError(403, "NOT_A_MEMBER", "The token user is not a current member of this organization");
    await client.query("INSERT INTO catizen.fix_cursors(org_id) VALUES($1) ON CONFLICT (org_id) DO NOTHING", [orgId]);
    const { rows: [cursor] } = await client.query<{ last_sequence: string }>(
      "SELECT last_sequence FROM catizen.fix_cursors WHERE org_id=$1 FOR UPDATE", [orgId]);
    const { rows: [existing] } = await client.query<{ sequence: string; payload_digest: string }>(
      "SELECT sequence, payload_digest FROM catizen.fix_events WHERE org_id=$1 AND event_id=$2", [orgId, event.eventId]);
    if (existing) {
      await client.query("COMMIT");
      if (existing.payload_digest !== payloadDigest) throw new FixSyncError(409, "EVENT_CONFLICT", "This eventId was already used for a different event");
      return { sequence: existing.sequence, duplicate: true };
    }
    if (event.type !== "save") {
      const target = await client.query(`SELECT 1 FROM catizen.fix_events
        WHERE org_id=$1 AND fix_id=$2 AND event_type='save' LIMIT 1`, [orgId, event.id]);
      if (!target.rowCount) throw new FixSyncError(404, "FIX_NOT_FOUND", "The fix was not found in this organization");
    }
    const next = BigInt(cursor?.last_sequence ?? "0") + 1n;
    if (next > maxFixSequence) throw new FixSyncError(503, "FIX_FEED_EXHAUSTED", "The fix feed cannot accept more events");
    const sequence = next.toString();
    await client.query(
      `INSERT INTO catizen.fix_events(org_id,sequence,event_id,actor_id,event_type,fix_id,payload_digest,payload)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
      [orgId, sequence, event.eventId, userId, event.type, event.id, payloadDigest, payload]);
    await client.query("UPDATE catizen.fix_cursors SET last_sequence=$2 WHERE org_id=$1", [orgId, sequence]);
    await client.query("COMMIT");
    return { sequence, duplicate: false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// Returns committed events after `since` in sequence order. nextCursor echoes `since` when the page is empty.
// `limit` (up to 500) lets a cold client download the seeded library in one round trip.
export async function readFixFeed(db: Pool, orgId: string, userId: string, since: string | null, options: { limit?: string | null } = {}) {
  const cursor = parseFixCursor(since);
  const requested = options.limit == null ? fixFeedPageSize : Number(options.limit);
  if (!Number.isInteger(requested) || requested < 1 || requested > maxFixFeedPageSize) {
    throw new FixSyncError(422, "INVALID_LIMIT", `limit must be an integer from 1 to ${maxFixFeedPageSize}`);
  }
  const pageSize = requested;
  const member = await db.query("SELECT 1 FROM catizen.memberships WHERE org_id=$1 AND user_id=$2", [orgId, userId]);
  if (!member.rowCount) throw new FixSyncError(403, "NOT_A_MEMBER", "The token user is not a current member of this organization");
  const { rows } = await db.query<{ sequence: string; payload: FixEvent }>(
    `SELECT sequence, payload FROM catizen.fix_events
     WHERE org_id=$1 AND sequence > $2::bigint ORDER BY sequence LIMIT $3`,
    [orgId, cursor, pageSize + 1]);
  const page = rows.slice(0, pageSize);
  return {
    items: page.map((row) => row.payload),
    nextCursor: page.at(-1)?.sequence ?? cursor,
    hasMore: rows.length > page.length,
  };
}

// NET-03/04: transfer reports. A rejected transfer (the fix did not apply here) is recorded apart from the
// append-only feed, so it never counts as a defect and older clients' cursor continuity is unaffected.
export async function recordTransferReport(db: Pool, orgId: string, userId: string, body: Record<string, unknown>) {
  exactFields(body, "Transfer report", ["eventId", "id", "reason"], ["environment"]);
  if (typeof body.eventId !== "string" || !fixEventIdPattern.test(body.eventId)) invalid("eventId must be a UUID");
  const id = fixId(body.id);
  if (!transferRejections.includes(body.reason as TransferRejection)) invalid(`reason must be one of ${transferRejections.join(", ")}`);
  const environment = body.environment === undefined ? null : text(body.environment, "environment", 200);
  const member = await db.query("SELECT 1 FROM catizen.memberships WHERE org_id=$1 AND user_id=$2", [orgId, userId]);
  if (!member.rowCount) throw new FixSyncError(403, "NOT_A_MEMBER", "The token user is not a current member of this organization");
  const target = await db.query("SELECT 1 FROM catizen.fix_events WHERE org_id=$1 AND fix_id=$2 AND event_type='save' LIMIT 1", [orgId, id]);
  if (!target.rowCount) throw new FixSyncError(404, "FIX_NOT_FOUND", "The fix was not found in this organization");
  const { rowCount } = await db.query(
    `INSERT INTO catizen.fix_transfer_reports(org_id, event_id, fix_id, actor_id, reason, environment)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (org_id, event_id) DO NOTHING`,
    [orgId, body.eventId, id, userId, body.reason, environment]);
  return { eventId: body.eventId, duplicate: !rowCount };
}

export async function readTransferReports(db: Pool, orgId: string, userId: string) {
  const member = await db.query("SELECT 1 FROM catizen.memberships WHERE org_id=$1 AND user_id=$2", [orgId, userId]);
  if (!member.rowCount) throw new FixSyncError(403, "NOT_A_MEMBER", "The token user is not a current member of this organization");
  const { rows } = await db.query<{ fix_id: string; reason: string; count: string }>(
    `SELECT fix_id, reason, count(*)::text AS count FROM catizen.fix_transfer_reports
     WHERE org_id=$1 GROUP BY fix_id, reason ORDER BY fix_id, reason LIMIT 5000`, [orgId]);
  const byFix = new Map<string, Record<string, number>>();
  for (const row of rows) {
    const reasons = byFix.get(row.fix_id) ?? {};
    reasons[row.reason] = Number(row.count);
    byFix.set(row.fix_id, reasons);
  }
  return { items: [...byFix].map(([id, reasons]) => ({ id, reasons })) };
}
