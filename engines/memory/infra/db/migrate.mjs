import pg from "pg";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const connectionString = process.env.CATIZEN_DATABASE_URL || process.env.DATABASE_URL;
if (!connectionString) {
  console.error("Set CATIZEN_DATABASE_URL or DATABASE_URL to the database connection URL");
  process.exit(1);
}
const parsed = new URL(connectionString);
const local = ["localhost", "127.0.0.1", "postgres"].includes(parsed.hostname);
const ssl = (process.env.PGSSLMODE === "require" || parsed.searchParams.get("sslmode") === "require" || process.env.RENDER === "true") && !local
  ? { rejectUnauthorized: false }
  : undefined;
const client = new pg.Client({ connectionString, ...(ssl ? { ssl } : {}) });
const directory = dirname(fileURLToPath(import.meta.url));
try {
  await client.connect();
  await client.query("CREATE TABLE IF NOT EXISTS public.catizen_schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  const files = (await readdir(directory)).filter((name) => /^[0-9]{3}_.*\.sql$/.test(name)).sort();
  let applied = 0;
  for (const filename of files) {
    const { rowCount } = await client.query("SELECT 1 FROM public.catizen_schema_migrations WHERE filename=$1", [filename]);
    if (rowCount) { console.log(`skip ${filename}`); continue; }
    console.log(`apply ${filename}`);
    await client.query(await readFile(join(directory, filename), "utf8"));
    await client.query("INSERT INTO public.catizen_schema_migrations(filename) VALUES($1)", [filename]);
    applied++;
  }
  console.log(`migrations applied in this run: ${applied}`);
} catch (error) {
  console.error("Database migration failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally { await client.end().catch(() => undefined); }
