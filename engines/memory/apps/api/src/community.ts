import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { canonicalJson, digestJson } from "@catizen/protocol";
import { FixSyncError, parseFixEvent, type FixContent, type FixEvent } from "./fix-sync.ts";
import { inspectContributionSafety } from "./safety.ts";

export interface CommunityFixItem {
  eventId: string;
  id: string;
  createdAt: string;
  stack: string;
  difficulty: "common-ai-trap" | "niche";
  repo: string;
  license: string;
  prNumber: number;
  sourceUrl: string;
  commitSha: string;
  tags: string[];
  fix: FixContent;
}

const defaultFile = fileURLToPath(new URL("../../../data/community-fixes.json", import.meta.url));
let cachePath: string | undefined;
let cacheItems: CommunityFixItem[] = [];

const UNSAFE_PATTERNS = [
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|ghr|imn|imns|imnd|xox[baprs]|sk|pk)_[A-Za-z0-9_-]{12,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:[a-z0-9-]+\.)+(?:internal|corp|local|lan|private)\b/i,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i,
  /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
  /(?:^|[\s"'`])(?:\/Users\/[^/\s]+|\/home\/[^/\s]+|[A-Za-z]:\\Users\\[^\\\s]+)/,
];

export function isSafeForCommunitySharing(fix: FixContent): boolean {
  const fields = [fix.title, fix.symptom, fix.context, fix.rootCause ?? "", fix.resolution, fix.verification.check];
  if (fields.some((value) => UNSAFE_PATTERNS.some((pattern) => pattern.test(value)))) return false;
  return inspectContributionSafety(fix).safe;
}

function inferStack(fix: FixContent): string {
  const text = `${fix.title} ${fix.context} ${fix.symptom}`.toLowerCase();
  if (/\b(postgres|postgresql|pgvector|sqlite|mysql|prisma|drizzle|typeorm|knex|redis|valkey|sql|database|migration)\b/.test(text)) return "Postgres / DB";
  if (/\b(react|next\.?js|svelte|vue|vite|dom|css|browser|hydration|radix|tanstack|swr|jsx|tsx)\b/.test(text)) return "React / Frontend";
  if (/\b(python|fastapi|django|flask|pydantic|pytest|uvicorn|asyncio|urllib3|httpx|sqlalchemy|celery)\b/.test(text)) return "Python / Backend";
  if (/\b(rust|tokio|golang|\bgo\b|docker|kubernetes|caddy|nginx|envoy|systemd|linux|kernel|grpc|tls|tcp|socket)\b/.test(text)) return "Systems / Infra";
  if (/\b(typescript|node\.?js|javascript|express|fastify|hono|nestjs|undici|zod|axios|vitest|eslint|npm)\b/.test(text)) return "TypeScript / Node";
  return "Community";
}

export function communitySeedEnabled(): boolean {
  return process.env.CATIZEN_SEED_COMMUNITY_FIXES === "1";
}

function readItems(): CommunityFixItem[] {
  const path = process.env.CATIZEN_COMMUNITY_FIXES_FILE || defaultFile;
  if (cachePath === path) return cacheItems;
  cachePath = path;
  cacheItems = [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    const entries = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items) ? (parsed as { items: unknown[] }).items : []);
    cacheItems = entries.flatMap((entry): CommunityFixItem[] => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const item = entry as Record<string, unknown>;
      if (typeof item.eventId !== "string" || typeof item.id !== "string" || typeof item.createdAt !== "string" ||
          typeof item.stack !== "string" || !["common-ai-trap", "niche"].includes(String(item.difficulty)) ||
          typeof item.repo !== "string" || typeof item.license !== "string" || !Number.isSafeInteger(item.prNumber) ||
          typeof item.sourceUrl !== "string" || typeof item.commitSha !== "string" || !Array.isArray(item.tags) ||
          !item.tags.every((tag) => typeof tag === "string")) return [];
      try {
        const event = parseFixEvent({ eventId: item.eventId, type: "save", id: item.id, createdAt: item.createdAt, fix: item.fix });
        if (event.type !== "save") return [];
        return [{ eventId: event.eventId, id: event.id, createdAt: event.createdAt, stack: item.stack, difficulty: item.difficulty as CommunityFixItem["difficulty"], repo: item.repo, license: item.license, prNumber: item.prNumber as number, sourceUrl: item.sourceUrl, commitSha: item.commitSha, tags: item.tags as string[], fix: event.fix }];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
  return cacheItems;
}

function filterCommunityFixes(items: CommunityFixItem[], params: URLSearchParams) {
  const q = (params.get("q") ?? "").trim().toLocaleLowerCase();
  const stack = params.get("stack");
  const difficulty = params.get("difficulty");
  const license = params.get("license");
  const filtered = items.filter((item) => {
    const haystack = [item.fix.title, item.fix.symptom, item.fix.context, item.fix.rootCause, item.fix.resolution, item.repo, ...item.tags].join(" ").toLocaleLowerCase();
    return (!q || haystack.includes(q)) && (!stack || stack === item.stack) && (!difficulty || difficulty === item.difficulty) && (!license || license === item.license);
  });
  return { total: items.length, filtered: filtered.length, stacks: [...new Set(items.map((item) => item.stack))].sort(), difficulties: [...new Set(items.map((item) => item.difficulty))].sort(), licenses: [...new Set(items.map((item) => item.license))].sort(), items: filtered };
}

export function listCommunityFixes(params: URLSearchParams) {
  return filterCommunityFixes(readItems(), params);
}

async function readSharedCommunityFixes(db: Pool): Promise<CommunityFixItem[]> {
  try {
    const { rows } = await db.query<{
      id: string;
      event_id: string;
      stack: string;
      difficulty: "common-ai-trap" | "niche";
      tags: string[];
      fix: FixContent;
      created_at: Date | string;
    }>(
      `SELECT id, event_id, stack, difficulty, tags, fix, created_at
       FROM catizen.community_fixes
       ORDER BY published_at DESC
       LIMIT 500`,
    );
    return rows.flatMap((row): CommunityFixItem[] => {
      try {
        const createdAt = row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at);
        const event = parseFixEvent({ eventId: row.event_id, type: "save", id: row.id, createdAt, fix: row.fix });
        if (event.type !== "save") return [];
        return [{
          eventId: event.eventId,
          id: event.id,
          createdAt: event.createdAt,
          stack: row.stack || "Community",
          difficulty: row.difficulty === "common-ai-trap" ? "common-ai-trap" : "niche",
          repo: "community",
          license: "Community",
          prNumber: 0,
          sourceUrl: "",
          commitSha: "",
          tags: Array.isArray(row.tags) && row.tags.length ? row.tags : ["community"],
          fix: event.fix,
        }];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

export async function listAllCommunityFixes(db: Pool, params: URLSearchParams) {
  const staticItems = readItems();
  const sharedItems = await readSharedCommunityFixes(db);
  if (!sharedItems.length) return filterCommunityFixes(staticItems, params);
  const seen = new Set(sharedItems.map((item) => item.id));
  const merged = [...sharedItems, ...staticItems.filter((item) => !seen.has(item.id))];
  return filterCommunityFixes(merged, params);
}

export async function publishCommunityFix(db: Pool, orgId: string, event: Extract<FixEvent, { type: "save" }>): Promise<boolean> {
  if (!isSafeForCommunitySharing(event.fix)) return false;
  let share = false;
  try {
    const { rows: [org] } = await db.query<{ share_fixes_to_community: boolean }>(
      "SELECT share_fixes_to_community FROM catizen.organizations WHERE id=$1",
      [orgId],
    );
    share = org?.share_fixes_to_community === true;
  } catch (error) {
    if ((error as { code?: string }).code === "42703") return false;
    throw error;
  }
  if (!share) return false;
  const stack = inferStack(event.fix);
  const tags = ["community", stack.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")].filter(Boolean);
  const inserted = await db.query(
    `INSERT INTO catizen.community_fixes(id, event_id, source_org_id, stack, difficulty, tags, fix, created_at)
     VALUES($1, $2, $3, $4, 'niche', $5::text[], $6::jsonb, $7)
     ON CONFLICT (id) DO NOTHING`,
    [event.id, event.eventId, orgId, stack, [...new Set(tags)], canonicalJson(event.fix), event.createdAt],
  );
  return (inserted.rowCount ?? 0) > 0;
}

export async function seedCommunityFixesForOrg(db: Pool, orgId: string, userId: string): Promise<{ seeded: number; skipped: number; total: number }> {
  const items = readItems();
  if (!items.length) return { seeded: 0, skipped: 0, total: 0 };
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const member = await client.query("SELECT 1 FROM catizen.memberships WHERE org_id=$1 AND user_id=$2", [orgId, userId]);
    if (!member.rowCount) throw new FixSyncError(403, "NOT_A_MEMBER", "The session user is not a current member of this organization");
    await client.query("INSERT INTO catizen.fix_cursors(org_id) VALUES($1) ON CONFLICT (org_id) DO NOTHING", [orgId]);
    const { rows: [cursor] } = await client.query<{ last_sequence: string }>("SELECT last_sequence FROM catizen.fix_cursors WHERE org_id=$1 FOR UPDATE", [orgId]);
    const existing = await client.query<{ event_id: string }>("SELECT event_id FROM catizen.fix_events WHERE org_id=$1", [orgId]);
    const existingIds = new Set(existing.rows.map((row) => row.event_id));
    let sequence = BigInt(cursor?.last_sequence ?? "0");
    const sequences: string[] = [];
    const eventIds: string[] = [];
    const fixIds: string[] = [];
    const payloadDigests: string[] = [];
    const payloads: string[] = [];
    for (const item of items) {
      if (existingIds.has(item.eventId)) continue;
      const event = { eventId: item.eventId, type: "save" as const, id: item.id, createdAt: item.createdAt, fix: item.fix };
      const payloadDigest = digestJson(event);
      const payload = canonicalJson(event);
      sequence += 1n;
      sequences.push(sequence.toString());
      eventIds.push(event.eventId);
      fixIds.push(event.id);
      payloadDigests.push(payloadDigest);
      payloads.push(payload);
      existingIds.add(item.eventId);
    }
    const seeded = sequences.length;
    if (seeded) {
      await client.query(
        `INSERT INTO catizen.fix_events(org_id,sequence,event_id,actor_id,event_type,fix_id,payload_digest,payload)
         SELECT $1::uuid, seq, eid, $2::uuid, 'save', fid, pdig, pay
         FROM unnest($3::bigint[], $4::uuid[], $5::text[], $6::text[], $7::jsonb[]) AS t(seq, eid, fid, pdig, pay)`,
        [orgId, userId, sequences, eventIds, fixIds, payloadDigests, payloads],
      );
      await client.query("UPDATE catizen.fix_cursors SET last_sequence=$2 WHERE org_id=$1", [orgId, sequence.toString()]);
    }
    await client.query("COMMIT");
    return { seeded, skipped: items.length - seeded, total: items.length };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
