import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { callGraph, dependencyClosure, dependentClosure, relatedSymbols, updateCapabilityIndex } from "../src/capability.ts";

function repo() {
  const root = mkdtempSync(join(tmpdir(), "catizen-capability-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/helper.ts"), "export function normalize(key: string) { return key.trim(); }\nexport const retryDelay = (n: number) => 2 ** n;\n");
  writeFileSync(join(root, "src/cache.ts"), "import { normalize } from './helper.js';\nexport class Cache {\n  load(key: string, signal?: AbortSignal) { return fetch(normalize(key), { signal }); }\n}\n");
  writeFileSync(join(root, "src/api.mjs"), "import * as helper from './helper.js';\nimport { Cache } from './cache.js';\nexport function handler(key) { const cache = new Cache(); return cache.load(helper.normalize(key)); }\n");
  return root;
}

test("capability index parses symbols, capabilities, bindings and resolves cross-file calls", () => {
  const root = repo();
  try {
    const { index, stats } = updateCapabilityIndex(root);
    assert.equal(stats.parsed, 3);
    const cache = index.files["src/cache.ts"]!;
    const method = cache.symbols.find(symbol => symbol.name === "Cache.load")!;
    assert.ok(method.capabilities.includes("cancellation"));
    assert.ok(method.capabilities.includes("io"));
    assert.equal(cache.imports[0]!.toPath, "src/helper.ts", "./helper.js resolves to the TypeScript source");
    const edges = callGraph(index);
    assert.ok(edges.some(edge => edge.from === "src/cache.ts#Cache" && edge.to === "src/helper.ts#normalize"));
    assert.ok(edges.some(edge => edge.from === "src/api.mjs#handler" && edge.to === "src/helper.ts#normalize"), "namespace imports resolve");
    assert.deepEqual(dependencyClosure(index, ["src/api.mjs"]), ["src/cache.ts", "src/helper.ts"]);
    assert.deepEqual(dependentClosure(index, ["src/helper.ts"]), ["src/api.mjs", "src/cache.ts"]);
    const related = relatedSymbols(index, { names: ["normalize"] });
    assert.ok(related.callers.some(item => item.name === "handler"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("re-indexing reuses unchanged files and re-parses only edits", () => {
  const root = repo();
  try {
    updateCapabilityIndex(root);
    const again = updateCapabilityIndex(root);
    assert.deepEqual([again.stats.parsed, again.stats.reused], [0, 3]);
    writeFileSync(join(root, "src/helper.ts"), "export function normalize(key: string) { return key.toLowerCase(); }\n");
    const edited = updateCapabilityIndex(root);
    assert.deepEqual([edited.stats.parsed, edited.stats.reused], [1, 2]);
    writeFileSync(join(root, "src/extra.ts"), "export const x = 1;\n");
    const added = updateCapabilityIndex(root);
    assert.equal(added.stats.parsed, 1);
    assert.equal(added.index.files["src/cache.ts"]!.imports[0]!.toPath, "src/helper.ts");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
