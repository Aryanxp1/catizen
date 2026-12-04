import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SavedFix } from "../src/fix-store.ts";
import { buildImmunityGraph, canonicalFamily, neighborhood, summarizeFamilies, toDot } from "../src/immunity-graph.ts";
import { matchFixToRepository, operatorsForFamilies, profileRepository, propagate, readPropagationConfig, writePropagationConfig } from "../src/propagation.ts";

const fix = (id: string, overrides: Partial<SavedFix>): SavedFix => ({
  id: `sha256:${id.padEnd(64, "0")}`, createdAt: "2026-12-01T00:00:00.000Z", title: "t", symptom: "s", context: "c", resolution: "r",
  verification: { check: "node --test", outcome: "passed" }, ...overrides,
});

const staleCache = fix("a1", {
  title: "Stale cache refresh overwrote newer value", createdAt: "2026-12-02T00:00:00.000Z",
  symptom: "An in-flight cache load resolved after invalidate and cached a stale value.",
  context: "p-queue async cache with pending promise per key", resolution: "Capture a generation before the fetcher and discard late results.",
  helpedCount: 2,
});
const pythonFix = fix("b2", { title: "urllib3 retry overflow", symptom: "Retry backoff raises OverflowError in urllib3 retry.py", context: "Python requests", resolution: "Clamp the factor in retry.py" });
const unrelated = fix("c3", { title: "Timezone parse", symptom: "UTC offset parsed wrong for DST", context: "date formatting", resolution: "Use the tz database" });
const zodFix = fix("e5", { title: "Zod union error explosion", symptom: "A z.union error message grows exponentially", context: "zod schema parsing", resolution: "Cap the repeated union issues" });

function repo() {
  const root = mkdtempSync(join(tmpdir(), "catizen-network-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "app", dependencies: { "p-queue": "8" } }));
  writeFileSync(join(root, "src/cache.mjs"), "export function createCache(fetcher) { const pending = new Map(); /* invalidate cache, in-flight load */ return { async load(key) { return fetcher(key); }, invalidate() { pending.clear(); } }; }\n");
  writeFileSync(join(root, "src/cache.test.mjs"), "setTimeout(() => {}, 1); // retries timezone utc\n");
  execFileSync("git", ["add", "."], { cwd: root });
  return root;
}

test("propagation is opt-in, profiles product code, and matches only relevant same-language fixes", () => {
  const root = repo();
  try {
    assert.equal(readPropagationConfig(root).enabled, false);
    writePropagationConfig(root, { enabled: true });
    assert.equal(readPropagationConfig(root).enabled, true);
    const profile = profileRepository(root);
    assert.equal(profile.language, "javascript");
    assert.equal(profile.name, "app");
    assert.ok(profile.technologies.includes("p-queue"), "runtime dependency provides a concrete product anchor");
    assert.ok(profile.families.includes("caching"));
    assert.ok(!profile.families.includes("timezone"), "test files do not define the repository's behavior");
    assert.ok(matchFixToRepository(staleCache, profile));
    assert.equal(matchFixToRepository(pythonFix, profile), undefined, "other-language fixes are filtered");
    assert.equal(matchFixToRepository(unrelated, profile), undefined);
    assert.equal(matchFixToRepository(zodFix, profile), undefined, "a different same-language product does not match");

    const first = propagate(root, [staleCache, pythonFix, unrelated]);
    assert.deepEqual(first.added.map(item => item.fixId), [staleCache.id]);
    const second = propagate(root, [staleCache, pythonFix, unrelated]);
    assert.equal(second.scanned, 0, "the cursor skips fixes already matched");
    const later = fix("d4", { ...staleCache, id: `sha256:${"d4".padEnd(64, "0")}`, createdAt: "2026-12-05T00:00:00.000Z", title: "Pending cache load leaks after invalidate" });
    assert.equal(propagate(root, [staleCache, later]).added.length, 1);
    const state = JSON.parse(readFileSync(join(root, ".catizen/advisories.json"), "utf8"));
    assert.equal(state.advisories.length, 2);
    assert.ok(operatorsForFamilies(["caching", "retry"]).includes("latency_inversion"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("immunity graph links fixes, protections and discoveries through canonical families", () => {
  assert.equal(canonicalFamily("async-concurrency"), canonicalFamily("concurrency"));
  assert.equal(canonicalFamily("stale-state"), "caching");
  const graph = buildImmunityGraph({
    fixes: [staleCache, pythonFix],
    lock: { schema_version: 2, vaccines: [{ digest: "p1", fixId: staleCache.id, family: "caching", state: "protected", environment: { runtime: "node", dependencyHash: "x" }, watchPaths: ["src/cache.mjs"] }] },
    discoveries: [{ signature: "sha256:1", violation: "stale value cached", families: ["stale-state"], derivative: { title: "stale", evidenceLevel: "independently-verified", publishable: true } }],
    repoLabel: "app",
  });
  const caching = summarizeFamilies(graph).find(item => item.family === "caching")!;
  assert.equal(caching.protections, 1);
  assert.equal(caching.discoveries, 1);
  assert.ok(caching.fixes >= 1);
  assert.ok(caching.verifiedReuse >= 2);
  assert.ok(graph.edges.some(item => item.from === `fix:${staleCache.id}` && item.to === "protection:p1" && item.kind === "verified_as"));
  const focused = neighborhood(graph, "family:caching", 1);
  assert.ok(focused.nodes.some(item => item.id === "discovery:sha256:1"));
  assert.match(toDot(focused), /digraph immunity/);
});
