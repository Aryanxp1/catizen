import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { RegistrySyncError, syncRegistry } from "@catizen/engine";

async function optionalJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function pinnedDigests(data: unknown): string[] {
  if (data === undefined) return [];
  const lock = data as { schema_version?: unknown; vaccines?: unknown };
  if (!lock || lock.schema_version !== 1 || !Array.isArray(lock.vaccines) || lock.vaccines.length > 25) {
    throw new Error("Invalid catizen.lock.json");
  }
  return lock.vaccines.map((entry: { digest?: unknown } | null) => {
    if (typeof entry?.digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(entry.digest)) {
      throw new Error("Invalid vaccine digest in catizen.lock.json");
    }
    return entry.digest;
  });
}

export async function syncLocalRegistry(repo: string, address: string, keyPath: string) {
  if (!(await stat(repo)).isDirectory()) throw new Error("Registry sync requires an existing repository directory");
  const directory = resolve(repo, ".catizen/cache");
  const file = resolve(directory, "registry.json");
  const guard = resolve(directory, "registry.lock");
  const temporary = resolve(directory, `registry-${randomUUID()}.tmp`);
  await mkdir(directory, { recursive: true });

  const handle = await open(guard, "wx").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new RegistrySyncError("A registry sync owns the local cache lock");
    throw error;
  });
  try {
    const [publicKey, cached, lock] = await Promise.all([
      readFile(keyPath, "utf8"),
      optionalJson(file),
      optionalJson(resolve(repo, "catizen.lock.json")),
    ]);
    const result = await syncRegistry({ address, publicKey, cached, approved: pinnedDigests(lock) });
    await writeFile(temporary, JSON.stringify(result.cache), { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
    return result.summary;
  } finally {
    await handle.close();
    await Promise.all([rm(guard), rm(temporary, { force: true })]);
  }
}
