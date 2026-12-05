import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Pool, PoolClient } from "pg";
import { digestJson } from "@catizen/protocol";
import { listCommunityFixes, seedCommunityFixesForOrg } from "../src/community.ts";

const temp = mkdtempSync(join(tmpdir(), "catizen-community-"));
const originalFile = process.env.CATIZEN_COMMUNITY_FIXES_FILE;
const makeItem = (n: number, overrides: Record<string, unknown> = {}) => {
  const fix = { title: `Repair ${n}`, symptom: `symptom ${n}`, context: "Node project", rootCause: "stale state", resolution: "guard the update", verification: { check: "node --test", outcome: "passed" as const } };
  return { eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, id: digestJson(fix), createdAt: "2026-01-01T00:00:00.000Z", stack: n === 1 ? "TypeScript" : "Node.js", difficulty: n === 1 ? "common-ai-trap" : "niche", repo: `owner/repo-${n}`, license: n === 1 ? "MIT" : "Apache-2.0", prNumber: 100 + n, sourceUrl: `https://github.com/owner/repo-${n}/pull/${100 + n}`, commitSha: "a".repeat(40), tags: [`tag-${n}`], fix, ...overrides };
};
const fixturePath = join(temp, "fixes.json");
process.env.CATIZEN_COMMUNITY_FIXES_FILE = fixturePath;

after(() => {
  if (originalFile === undefined) delete process.env.CATIZEN_COMMUNITY_FIXES_FILE;
  else process.env.CATIZEN_COMMUNITY_FIXES_FILE = originalFile;
  rmSync(temp, { recursive: true, force: true });
});

test("community listing lazily loads, filters fields, and skips malformed entries", () => {
  writeFileSync(fixturePath, JSON.stringify([makeItem(1), makeItem(2), { ...makeItem(3), fix: { title: "invalid" } }]));
  assert.deepEqual(listCommunityFixes(new URLSearchParams("q=STALE&stack=TypeScript")), {
    total: 2, filtered: 1, stacks: ["Node.js", "TypeScript"], difficulties: ["common-ai-trap", "niche"], licenses: ["Apache-2.0", "MIT"], items: [makeItem(1)],
  });
  assert.equal(listCommunityFixes(new URLSearchParams("license=Apache-2.0&difficulty=niche")).filtered, 1);
});

test("seeding writes validated events once per organization in one locked transaction", async () => {
  writeFileSync(fixturePath, JSON.stringify([makeItem(1), makeItem(2)]));
  const queries: string[] = [];
  const eventIds = new Set<string>();
  let cursor = "0";
  const client = {
    async query(sql: string, values: unknown[] = []) {
      queries.push(sql.trim());
      if (sql.includes("SELECT 1 FROM catizen.memberships")) return { rowCount: 1, rows: [{}] };
      if (sql.includes("SELECT last_sequence")) return { rowCount: 1, rows: [{ last_sequence: cursor }] };
      if (sql.includes("SELECT event_id FROM catizen.fix_events")) return { rowCount: eventIds.size, rows: [...eventIds].map((event_id) => ({ event_id })) };
      if (sql.includes("INSERT INTO catizen.fix_events")) {
        const ids = Array.isArray(values[3]) ? values[3] : [values[2]];
        for (const id of ids) eventIds.add(String(id));
        return { rowCount: ids.length, rows: [] };
      }
      if (sql.includes("UPDATE catizen.fix_cursors")) cursor = String(values[1]);
      return { rowCount: 1, rows: [] };
    },
    release() {},
  } as unknown as PoolClient;
  const pool = { connect: async () => client } as unknown as Pool;
  assert.deepEqual(await seedCommunityFixesForOrg(pool, "org-1", "user-1"), { seeded: 2, skipped: 0, total: 2 });
  assert.deepEqual(await seedCommunityFixesForOrg(pool, "org-1", "user-1"), { seeded: 0, skipped: 2, total: 2 });
  assert.equal(eventIds.size, 2);
  assert.equal(queries.filter((query) => query.includes("INSERT INTO catizen.fix_events")).length, 1);
  assert.equal(queries.filter((query) => query === "BEGIN").length, 2);
  assert.equal(queries.filter((query) => query === "COMMIT").length, 2);
  assert.equal(queries.filter((query) => query.includes("FOR UPDATE")).length, 2);
});
