import type { Pool } from "pg";

export const digestPattern = /^sha256:[a-f0-9]{64}$/;
const families = ["stale_completion", "queued_cancellation", "duplicate_execution"];

export class RegistryInputError extends Error {}

export function registryQueries(db: Pool) {
  return {
    async ready() {
      const { rows: [row] } = await db.query(`
        SELECT to_regclass('catizen.registry_public_versions') IS NOT NULL
          AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS ready
      `);
      return row?.ready === true;
    },
    async explore(params: URLSearchParams) {
      const search = params.get("q")?.trim() ?? "";
      const family = params.get("family") || null;
      const version = params.get("version")?.trim() || null;
      const cursor = params.get("cursor") || null;
      const rawLevel = params.get("level") || null;
      if (search.length > 160 || (family !== null && !families.includes(family)) ||
          (version !== null && version.length > 128) ||
          (cursor !== null && !digestPattern.test(cursor)) ||
          (rawLevel !== null && !/^[234]$/.test(rawLevel))) {
        throw new RegistryInputError("Invalid registry filter or cursor");
      }

      const { rows } = await db.query(`
        SELECT id, version, digest, title, contract, "failureFamily", level, state
        FROM catizen.registry_public_versions
        WHERE state = 'published'
          AND ($1::text = '' OR to_tsvector('simple', concat_ws(' ', id, title, contract, "failureFamily"))
            @@ websearch_to_tsquery('simple', $1))
          AND ($2::text IS NULL OR "failureFamily" = $2)
          AND ($3::text IS NULL OR version = $3)
          AND ($4::int IS NULL OR level >= $4)
          AND ($5::text IS NULL OR digest > $5)
        ORDER BY digest LIMIT 26
      `, [search, family, version, rawLevel, cursor]);
      const items = rows.slice(0, 25);
      return { items, nextCursor: rows.length > items.length ? items.at(-1)?.digest : null };
    },
    async version(digest: string) {
      if (!digestPattern.test(digest)) throw new RegistryInputError("Invalid vaccine digest");
      const { rows: [row] } = await db.query(`
        SELECT version.*, (
          SELECT coalesce(jsonb_agg(s ORDER BY s.digest), '[]'::jsonb) FROM (
            SELECT kind, digest, "sourceUri" FROM catizen.registry_public_evidence
            WHERE version_digest = $1
          ) s
        ) AS evidence FROM catizen.registry_public_versions version WHERE version.digest = $1
      `, [digest]);
      return row ?? null;
    },
    async changes(params: URLSearchParams) {
      const cursor = params.get("cursor") || "0";
      if (!/^(0|[1-9][0-9]{0,18})$/.test(cursor) || BigInt(cursor) > 9223372036854775807n) {
        throw new RegistryInputError("Invalid registry change cursor");
      }
      const { rows } = await db.query(`
        SELECT sequence::text, digest, state, signature, key_id AS "keyId"
        FROM catizen.registry_public_changes WHERE sequence > $1::bigint ORDER BY sequence LIMIT 101
      `, [cursor]);
      const items = rows.slice(0, 100);
      return { items, cursor: items.at(-1)?.sequence ?? cursor, hasMore: rows.length > items.length };
    },
  };
}
