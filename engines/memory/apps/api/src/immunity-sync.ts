import type { Pool } from "pg";
import { FixSyncError } from "./fix-sync.ts";

// MEM-06: shared repository immunity state. The server stores the newest verified entry per
// (organization, repository key, digest); it never executes checks and never trusts evidence itself.
const maxEntries = 500;
const maxEntryBytes = 32 * 1024;
const states = new Set(["applicable", "protected", "failing", "rejected", "unresolved"]);
export const repoKeyPattern = /^[a-f0-9]{32}$/;

export type ImmunityEntry = Record<string, unknown> & { digest: string; state: string };

function invalid(message: string): never {
  throw new FixSyncError(422, "INVALID_IMMUNITY_ENTRY", message);
}

function stringArray(value: unknown, label: string, max: number) {
  if (!Array.isArray(value) || value.length > max || !value.every(item => typeof item === "string" && item.length > 0 && item.length <= 400)) {
    invalid(`${label} must be an array of at most ${max} short strings`);
  }
}

export function parseImmunityPush(body: Record<string, unknown>): ImmunityEntry[] {
  const entries = body.entries;
  if (!Array.isArray(entries) || entries.length > maxEntries) invalid(`entries must be an array of at most ${maxEntries} items`);
  const seen = new Set<string>();
  return entries.map((raw, index) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) invalid(`entries[${index}] must be an object`);
    const entry = raw as Record<string, unknown>;
    if (typeof entry.digest !== "string" || !entry.digest || entry.digest.length > 200) invalid(`entries[${index}].digest is invalid`);
    if (seen.has(entry.digest)) invalid(`entries[${index}].digest is duplicated`);
    seen.add(entry.digest);
    if (typeof entry.state !== "string" || !states.has(entry.state)) invalid(`entries[${index}].state is invalid`);
    stringArray(entry.watchPaths, `entries[${index}].watchPaths`, 128);
    const check = entry.check as Record<string, unknown> | undefined;
    if (check !== undefined) {
      if (typeof check !== "object" || check === null) invalid(`entries[${index}].check is invalid`);
      stringArray(check.command, `entries[${index}].check.command`, 32);
      stringArray(check.testPaths, `entries[${index}].check.testPaths`, 32);
      if ((check.command as unknown[]).length === 0) invalid(`entries[${index}].check.command is empty`);
    }
    if (Buffer.byteLength(JSON.stringify(entry)) > maxEntryBytes) invalid(`entries[${index}] is too large`);
    return entry as ImmunityEntry;
  });
}

function verifiedAt(entry: ImmunityEntry): string | null {
  const evidence = entry.cachedEvidence as { verifiedAt?: unknown } | undefined;
  const value = typeof evidence?.verifiedAt === "string" ? Date.parse(evidence.verifiedAt) : Number.NaN;
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

export async function pushImmunity(pool: Pool, orgId: string, userId: string, repoKey: string, entries: ImmunityEntry[]) {
  if (!repoKeyPattern.test(repoKey)) throw new FixSyncError(422, "INVALID_REPOSITORY_KEY", "Repository key must be 32 hex characters");
  let accepted = 0;
  for (const entry of entries) {
    const { rowCount } = await pool.query(
      `INSERT INTO catizen.repo_immunity_entries(org_id, repo_key, digest, entry, verified_at, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (org_id, repo_key, digest) DO UPDATE SET entry = EXCLUDED.entry, verified_at = EXCLUDED.verified_at,
         updated_by = EXCLUDED.updated_by, updated_at = now()
       WHERE catizen.repo_immunity_entries.verified_at IS NULL
          OR (EXCLUDED.verified_at IS NOT NULL AND EXCLUDED.verified_at > catizen.repo_immunity_entries.verified_at)`,
      [orgId, repoKey, entry.digest, JSON.stringify(entry), verifiedAt(entry), userId],
    );
    accepted += rowCount ?? 0;
  }
  return { accepted, received: entries.length };
}

export async function pullImmunity(pool: Pool, orgId: string, repoKey: string) {
  if (!repoKeyPattern.test(repoKey)) throw new FixSyncError(422, "INVALID_REPOSITORY_KEY", "Repository key must be 32 hex characters");
  const { rows } = await pool.query<{ entry: ImmunityEntry }>(
    `SELECT entry FROM catizen.repo_immunity_entries WHERE org_id = $1 AND repo_key = $2 ORDER BY digest LIMIT $3`,
    [orgId, repoKey, maxEntries],
  );
  return { entries: rows.map(row => row.entry) };
}

// NET-06: exploration ledger shared by an organization's agents and CI runners.
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const maxMarksPerPush = 2000;
const maxMarksPerRead = 20000;

function digests(value: unknown, label: string, max: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max || !value.every(item => typeof item === "string" && digestPattern.test(item))) {
    throw new FixSyncError(422, "INVALID_EXPLORATION_MARKS", `${label} must be at most ${max} sha256 digests`);
  }
  return [...new Set(value as string[])];
}

export async function pushExploration(pool: Pool, orgId: string, userId: string, scenarioKey: string, body: Record<string, unknown>) {
  if (!repoKeyPattern.test(scenarioKey)) throw new FixSyncError(422, "INVALID_SCENARIO_KEY", "Scenario key must be 32 hex characters");
  for (const key of Object.keys(body)) if (key !== "schedules" && key !== "signatures") throw new FixSyncError(422, "INVALID_EXPLORATION_MARKS", "Unsupported field");
  const marks = [
    ...digests(body.schedules, "schedules", maxMarksPerPush).map(digest => ["schedule", digest] as const),
    ...digests(body.signatures, "signatures", 100).map(digest => ["signature", digest] as const),
  ];
  if (!marks.length) return { accepted: 0 };
  const { rowCount } = await pool.query(
    `INSERT INTO catizen.exploration_marks(org_id, scenario_key, kind, digest, actor_id)
     SELECT $1, $2, kind, digest, $3 FROM unnest($4::text[], $5::text[]) AS mark(kind, digest)
     ON CONFLICT DO NOTHING`,
    [orgId, scenarioKey, userId, marks.map(mark => mark[0]), marks.map(mark => mark[1])],
  );
  return { accepted: rowCount ?? 0 };
}

export async function pullExploration(pool: Pool, orgId: string, scenarioKey: string) {
  if (!repoKeyPattern.test(scenarioKey)) throw new FixSyncError(422, "INVALID_SCENARIO_KEY", "Scenario key must be 32 hex characters");
  const { rows } = await pool.query<{ kind: string; digest: string }>(
    `SELECT kind, digest FROM catizen.exploration_marks WHERE org_id = $1 AND scenario_key = $2
     ORDER BY created_at DESC LIMIT $3`, [orgId, scenarioKey, maxMarksPerRead]);
  return {
    schedules: rows.filter(row => row.kind === "schedule").map(row => row.digest),
    signatures: rows.filter(row => row.kind === "signature").map(row => row.digest),
  };
}
