import assert from "node:assert/strict";
import { test } from "node:test";
import type { InferenceClient } from "@catizen/inference";
import { digestJson, parseManifest } from "@catizen/protocol";
import { importDraft } from "../src/index.ts";

const url = "https://github.com/example/queue";
const api = "https://api.github.com/repos/example/queue";
const base = "a".repeat(40);
const fix = "b".repeat(40);
const linkedPull = (number: number) => ({
  event: "cross-referenced", source: { issue: { html_url: `${url}/pull/${number}`, pull_request: {} } },
});

function sourceFetch(responses: Record<string, unknown>): typeof fetch {
  return async request => {
    const key = String(request).replace(api, "");
    assert.ok(Object.hasOwn(responses, key), `Unexpected upstream request: ${request}`);
    const value = responses[key];
    return value instanceof Response ? value : Response.json(value);
  };
}

test("proposes a typed schedule and cites bounded public source, linked pull and immutable file evidence", async () => {
  const body = [
    "Work is queued with an already aborted signal. The promise never settles.",
    "The promise rejects with AbortError.",
    "```js\n// private draft retains upstream evidence separately\n```",
  ].join("\n");
  const patch = "+restore ordinary completion";
  const inference: Pick<InferenceClient, "extract"> = {
    async extract() {
      return {
        id: null, entities: [], relations: [], classifications: [], objects: [], data: null,
        fields: [{ field: "observed", label: "observed behavior", values: [
          { text: "The promise never settles.", label: "observed behavior", start: 0, end: 0, score: 0.8 },
          { text: "invented claim", label: "observed behavior", start: 0, end: 0, score: 0.8 },
        ] }],
        provenance: { provider: "sie", operation: "extract", modelId: "test", inputDigest: digestJson(body),
          cacheHit: false, latencyMs: 0, requestId: null, usage: null, attempts: 1 },
      };
    },
  };
  const output = await importDraft(`${url}/issues/7`, { inference, request: sourceFetch({
    "/issues/7": { number: 7, title: "Cancellation", body },
    "/issues/7/timeline?per_page=100": [linkedPull(8), linkedPull(8), { event: "closed", commit_id: fix }],
    "/pulls/8": { number: 8, title: "Fix cancellation", merged: true, merge_commit_sha: fix, commits: 1 },
    [`/commits/${fix}?per_page=100`]: { sha: fix, parents: [{ sha: base }], files: [
      { filename: "src/queue.ts", sha: "c".repeat(40), patch }, { filename: "test/queue.test.ts" },
    ] },
  }) });
  assert.equal(output.draft.status, "UNQUALIFIED");
  assert.deepEqual(output.draft.gaps, []);
  assert.deepEqual(output.evidence.revisions, { base, fix, basis: "ISSUE_CLOSING_COMMIT" });
  assert.equal(output.evidence.sources[1]?.sourceUrl, `${url}/pull/8`);
  assert.equal(output.evidence.files[0]?.patchDigest, digestJson(patch));
  assert.equal(output.evidence.files[1]?.testPath, true);
  assert.equal(output.evidence.extraction?.modelId, "test");
  assert.equal(output.evidence.claims.length, 4);
  for (const claim of output.evidence.claims) {
    assert.equal(`Cancellation\n\n${body}`.slice(claim.start, claim.end), claim.span);
    assert.equal(output.evidence.sources[0]?.evidenceDigest, claim.sourceDigest);
  }
  assert.equal(output.draft.proposal?.oracle.right, "AbortError");
  assert.throws(() => parseManifest(output.draft));
  assert.doesNotThrow(() => parseManifest({
    ...output.draft.proposal, schema_version: 1, id: "example.queue", version: "0.1.0", mutations: [],
    provenance: { source_url: `${url}/issues/7`, buggy_sha: base, fixed_sha: fix, license: "MIT", attribution: "Example" },
  }));
});

test("a closed issue or ambiguous PR references alone never assign a revision or invent a schedule", async () => {
  const output = await importDraft(`${url}/issues/7`, { request: sourceFetch({
    "/issues/7": { number: 7, title: "Missing context", state: "closed", body: "```\nalready aborted queued work never settles\nrejects with AbortError\n```" },
    "/issues/7/timeline?per_page=100": [linkedPull(8), linkedPull(9), { event: "closed", commit_id: null }],
  }) });
  assert.equal(output.draft.proposal, null);
  assert.deepEqual(output.evidence.revisions, { base: null, fix: null, basis: null });
  assert.ok(output.draft.gaps.includes("AMBIGUOUS_PULL_LINKS"));
  assert.ok(output.draft.gaps.includes("FIX_REVISION_UNRESOLVED"));
});

test("keeps a verified immutable fix candidate but leaves the base unknown for a possible rebase", async () => {
  const output = await importDraft(`${url}/pull/8`, { request: sourceFetch({
    "/pulls/8": { number: 8, title: "Change behavior", merged: true, merge_commit_sha: fix, commits: 3 },
    [`/commits/${fix}?per_page=100`]: { sha: fix, parents: [{ sha: base }], files: [] },
  }) });
  assert.deepEqual(output.evidence.revisions, { base: null, fix, basis: "MERGED_PULL" });
  assert.ok(output.draft.gaps.includes("BASE_REVISION_UNRESOLVED"));
});

test("keeps source and an explicit gap when supplementary GitHub history is unavailable", async () => {
  const output = await importDraft(`${url}/issues/7`, { request: sourceFetch({
    "/issues/7": { number: 7, title: "Incomplete source" },
    "/issues/7/timeline?per_page=100": new Response("Rate limit", { status: 429 }),
  }) });
  assert.equal(output.draft.status, "UNQUALIFIED");
  assert.equal(output.evidence.sources.length, 1);
  assert.ok(output.draft.gaps.includes("ISSUE_TIMELINE_UNAVAILABLE"));
});
