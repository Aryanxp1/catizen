import assert from "node:assert/strict";
import test from "node:test";
import { analyzeImplementationRequest, detectLanguages, detectProtectedCapabilityChanges, detectTechnologies, type PreemptiveCandidate } from "../src/preemptive.ts";
import type { ImmunityLockV2 } from "../src/immunity-memory.ts";

const hash = (char: string) => `sha256:${char.repeat(64)}`;

const candidates: PreemptiveCandidate[] = [
  {
    id: "queue-abort",
    title: "Queued task runs after abort",
    symptom: "Aborted queued tasks still execute",
    context: "p-queue concurrency limit with AbortSignal support",
    resolution: "Remove queued tasks when their AbortSignal fires before they start. Never run aborted work.",
    verification: { check: "Abort a queued task before start and assert it never executes." },
  },
  {
    id: "stale-cache",
    title: "Dashboard shows stale counts",
    symptom: "Dashboard keeps old counts after a mutation",
    context: "React Query memoized query results with a TTL",
    resolution: "Invalidate the cache key on every successful write before resolving.",
    verification: { check: "Write then read; assert the read reflects the write." },
  },
  {
    id: "utc-buckets",
    title: "Daily totals drift at midnight",
    symptom: "Daily totals shift near midnight",
    context: "timezone conversion of timestamps",
    resolution: "Bucket timestamps in UTC and convert only for display.",
    verification: { check: "Run with TZ=Asia/Kolkata and assert UTC buckets." },
  },
  {
    id: "cookie-redirect",
    title: "Session cookie lost on redirect",
    symptom: "Login session disappears after redirect",
    context: "session cookie auth flow",
    resolution: "Preserve SameSite and Secure attributes when re-issuing the session cookie.",
    verification: { check: "Follow the redirect and assert the cookie is still sent." },
  },
];

const request = "Add a concurrent p-queue React Query dashboard loader with caching and abort support";

test("an implementation request matches remembered failures in its behavioral families", () => {
  const { matched, promptInjection } = analyzeImplementationRequest(request, candidates);
  assert.deepEqual(matched.map((item) => item.id), ["queue-abort", "stale-cache"]);
  assert.equal(matched[0]?.family, "concurrency");
  assert.equal(matched[1]?.family, "caching");
  assert.equal(matched[0]?.checkHint, "Abort a queued task before start and assert it never executes.");
  assert.equal(matched[0]?.constraint, "Remove queued tasks when their AbortSignal fires before they start.");
  assert.ok((matched[0]?.score ?? 0) > (matched[1]?.score ?? 0));
  assert.ok(promptInjection.length > 0);
  assert.ok(!matched.some((item) => item.id === "cookie-redirect"), "unrelated family does not match");
});

test("generic behavioral overlap without a concrete product is not enough", () => {
  const generic: PreemptiveCandidate[] = [{
    id: "generic-cache",
    title: "Caching layer returns stale values",
    symptom: "Cached values are stale after a concurrent write",
    context: "caching with concurrent readers and writers",
    resolution: "Invalidate the cache entry on every successful write.",
    verification: { check: "Write then read and assert the fresh value." },
  }, ...Array.from({ length: 6 }, (_, index): PreemptiveCandidate => ({
    id: `filler-${index}`,
    title: `Unrelated formatting fix ${index}`,
    symptom: "Whitespace and label formatting",
    context: "documentation and copy edits",
    resolution: "Adjust the wording and indentation.",
    verification: { check: "Read the rendered page." },
  }))];
  const result = analyzeImplementationRequest("Add caching with concurrent readers and writers", generic);
  assert.deepEqual(result, { matched: [], promptInjection: "" });
});

test("concrete technologies and languages are detected, and languages gate matches", () => {
  assert.deepEqual([...detectTechnologies("Use axios with a retry loop")], ["axios"]);
  assert.ok(detectLanguages("pip install requests").has("python"));
  const pythonRequest = "Add caching to our Python service";
  const result = analyzeImplementationRequest(pythonRequest, candidates);
  assert.ok(!result.matched.some((item) => item.id === "stale-cache"));
});

test("the prompt injection is compact, bulleted, and carries constraints with checks", () => {
  const { promptInjection } = analyzeImplementationRequest(request, candidates);
  assert.ok(promptInjection.length <= 500, `length ${promptInjection.length}`);
  const lines = promptInjection.split("\n");
  assert.equal(lines[0], "Preemptive immunity (satisfy before coding):");
  assert.equal(lines.length, 3);
  for (const line of lines.slice(1)) {
    assert.match(line, /^- \[[a-z-]+\] .+ Check: .+/);
  }
});

test("maxConstraints limits how many constraints are returned and injected", () => {
  const { matched, promptInjection } = analyzeImplementationRequest(request, candidates, { maxConstraints: 1 });
  assert.deepEqual(matched.map((item) => item.id), ["queue-abort"]);
  assert.equal(promptInjection.split("\n").length, 2);
});

test("the prompt injection stays within 500 characters even with long remembered text", () => {
  const long = Array.from({ length: 6 }, (_, index): PreemptiveCandidate => ({
    id: `long-${index}`,
    title: `Concurrent cache abort failure ${index}`,
    symptom: "Concurrent cache abort race ".repeat(10),
    context: "p-queue React Query concurrency caching abort ".repeat(10),
    resolution: `Guard concurrent cache writes against abort race number ${index}. ${"Detail ".repeat(60)}`,
    verification: { check: `Run abort race ${index} under concurrency and assert consistent cache state. ${"x".repeat(200)}` },
  }));
  const { matched, promptInjection } = analyzeImplementationRequest(request, long, { maxConstraints: 6 });
  assert.ok(matched.length >= 2);
  assert.ok(promptInjection.length <= 500, `length ${promptInjection.length}`);
  assert.ok(promptInjection.startsWith("Preemptive immunity"));
});

test("an unrelated request returns no constraints and an empty injection", () => {
  const result = analyzeImplementationRequest("Rename the footer copyright label to 2026", candidates);
  assert.deepEqual(result, { matched: [], promptInjection: "" });
  assert.deepEqual(analyzeImplementationRequest(request, []), { matched: [], promptInjection: "" });
});

test("changed watched paths are detected for protected capabilities only", () => {
  const lock: ImmunityLockV2 = {
    schema_version: 2,
    vaccines: [
      {
        digest: hash("1"), state: "protected", environment: { runtime: "docker", dependencyHash: hash("e") },
        watchPaths: ["src/queue.ts"],
      },
      {
        digest: hash("2"), state: "applicable", environment: { runtime: "docker", dependencyHash: hash("e") },
        watchPaths: ["src/cache.ts", "src/db.ts"],
      },
      {
        digest: hash("3"), state: "rejected", environment: { runtime: "docker", dependencyHash: hash("e") },
        watchPaths: ["src/queue.ts"],
      },
    ],
  };

  assert.deepEqual(detectProtectedCapabilityChanges(["src/db.ts", "src/queue.ts"], lock), [
    { digest: hash("1"), matchedPaths: ["src/queue.ts"], state: "protected" },
    { digest: hash("2"), matchedPaths: ["src/db.ts"], state: "applicable" },
  ]);
  assert.deepEqual(detectProtectedCapabilityChanges(["README.md"], lock), []);
  assert.deepEqual(detectProtectedCapabilityChanges([], lock), []);
});
