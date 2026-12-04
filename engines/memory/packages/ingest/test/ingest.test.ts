import assert from "node:assert/strict";
import { test } from "node:test";
import { importSource, parseGitHubSource, SourceUnavailableError } from "../src/index.ts";

test("normalizes public GitHub references without a user-controlled API host", () => {
  const source = parseGitHubSource("https://github.com/sindresorhus/p-queue/issues/241?foo=bar#comment");
  assert.equal(source.sourceUrl, "https://github.com/sindresorhus/p-queue/issues/241");
  assert.equal(source.apiUrl, "https://api.github.com/repos/sindresorhus/p-queue/issues/241");
  for (const unsafe of [
    "http://github.com/sindresorhus/p-queue/issues/241",
    "https://github.com.example.org/sindresorhus/p-queue/issues/241",
    "https://name@github.com/sindresorhus/p-queue/issues/241",
    "https://github.com/sindresorhus/p-queue/issues/241/../../other",
  ]) assert.throws(() => parseGitHubSource(unsafe));
});

test("preserves source identity and content digest without treating a merged PR as proof", async () => {
  const fetchPublic: typeof fetch = async (url, options) => {
    assert.equal(url, "https://api.github.com/repos/example/queue/pulls/10");
    assert.equal(options?.redirect, "error");
    assert.equal(new Headers(options?.headers).get("authorization"), null);
    return Response.json({
      number: 10, title: "Queue settlement", body: "x".repeat(8_001), merged: true,
      merge_commit_sha: "a".repeat(40), updated_at: "2026-12-01T01:00:00Z",
    });
  };
  const ref = "https://github.com/example/queue/pull/10";
  const evidence = await importSource(ref, fetchPublic);
  assert.equal(evidence.status, "CANDIDATE");
  assert.equal(evidence.mergeCommitHint, "a".repeat(40));
  assert.equal(evidence.excerpt.length, 8_000);
  assert.equal(evidence.excerptTruncated, true);
  assert.equal((await importSource(ref, fetchPublic)).evidenceDigest, evidence.evidenceDigest);
});

test("rejects errors, unrelated source records, and oversized responses", async () => {
  const source = "https://github.com/example/queue/issues/10";
  for (const response of [
    new Response("rate limit", { status: 429 }),
    Response.json({ number: 11, title: "Other issue" }),
    new Response("x".repeat(512 * 1024 + 1)),
  ]) await assert.rejects(importSource(source, async () => response), SourceUnavailableError);
});
