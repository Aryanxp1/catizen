import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { digestJson } from "@catizen/protocol";
import { openFixStore, type FixInput } from "../src/fix-store.ts";

const fix: FixInput = {
  title: "Retry lost the saved result",
  symptom: "A repeated request created another memory entry.",
  context: "The client retried after its connection closed.",
  resolution: "Use a digest of canonical fix content as the primary key.",
  verification: { check: "node --test packages/mcp/test/fix-store.test.ts", outcome: "passed" },
};

test("fix store persists records and deduplicates identical content", () => {
  const directory = mkdtempSync(join(tmpdir(), "catizen-fix-store-"));
  const path = join(directory, "fixes.sqlite");
  try {
    const first = openFixStore(path);
    const saved = first.save(fix);
    assert.deepEqual(saved, { id: digestJson(fix), alreadySaved: false });
    first.close();

    const second = openFixStore(path);
    assert.deepEqual(second.save(fix), { id: saved.id, alreadySaved: true });
    const rows = second.list();
    assert.equal(rows.length, 1);
    assert.deepEqual({ title: rows[0]?.title, symptom: rows[0]?.symptom, context: rows[0]?.context,
      resolution: rows[0]?.resolution, verification: rows[0]?.verification }, fix);
    assert.equal(rows[0]?.id, saved.id);
    assert.ok(Number.isFinite(Date.parse(rows[0]?.createdAt ?? "")));
    second.close();

    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.ok(readFileSync(path).length > 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a legacy fix is searchable and its model-specific vectors survive restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "catizen-fix-vector-"));
  const path = join(directory, "fixes.sqlite");
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec("CREATE TABLE fixes (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, content TEXT NOT NULL)");
    const id = digestJson(fix);
    legacy.prepare("INSERT INTO fixes VALUES (?, ?, ?)").run(id, new Date().toISOString(), JSON.stringify(fix));
    legacy.close();
    const current = openFixStore(path);
    assert.deepEqual(current.lexical('request "retry"'), [id]);
    assert.deepEqual(current.lexical(")("), []);
    current.putVector(id, "first-model", Float32Array.of(0.6, 0.8));
    current.close();
    const reopened = openFixStore(path);
    try {
      assert.deepEqual(reopened.getVector(id, "first-model"), Float32Array.of(0.6, 0.8));
      assert.equal(reopened.getVector(id, "second-model"), undefined);
    } finally { reopened.close(); }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("synchronized fixes observe retired state and outcome once across replayed pages", () => {
  const directory = mkdtempSync(join(tmpdir(), "catizen-fix-events-"));
  const first = openFixStore(join(directory, "first"), true);
  const second = openFixStore(join(directory, "second"), true);
  try {
    const { id } = first.save(fix);
    first.mutate({ type: "outcome", id, outcome: "helped" });
    const firstPage = first.pending();
    second.applyPage(firstPage, "2");
    assert.equal(second.get(id)?.helpedCount, 1);
    assert.deepEqual(second.pending(), []);
    first.mutate({ type: "retire", id, reason: "Incorrect for the current API" });
    second.applyPage(first.pending(), "3");
    second.applyPage(firstPage, "2");
    assert.equal(second.get(id)?.helpedCount, 1);
    assert.equal(second.cursor(), "3");
    assert.deepEqual(second.list(), []);
    assert.deepEqual(second.lexical("request"), []);
    assert.equal(second.list(true)[0]?.retiredReason, "Incorrect for the current API");
  } finally {
    first.close();
    second.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejection history and local records survive restart with bounded diagnostics", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "catizen-fix-rejections-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "fixes.sqlite");
  const first = openFixStore(path, true);
  const { id } = first.save(fix);
  const rejectedIds = Array.from({ length: 12 }, () => randomUUID());
  const acceptedId = randomUUID();
  try {
    const save = first.pending()[0]!;
    first.reject(save.eventId, 422, "FIX_DIGEST_MISMATCH");
    first.mutate({ type: "outcome", id, outcome: "helped" }, acceptedId);
    for (const eventId of rejectedIds) {
      assert.equal(first.mutate({ type: "outcome", id, outcome: "helped" }, eventId), "RECORDED");
      first.reject(eventId, 409, "EVENT_CONFLICT");
      first.reject(eventId, 409, "EVENT_CONFLICT");
    }
    first.mutate({ type: "retire", id, reason: "Outdated" });
    const retirement = first.pending().find(event => event.type === "retire")!;
    first.reject(retirement.eventId, 404, "FIX_NOT_FOUND");
  } finally {
    first.close();
  }

  const reopened = openFixStore(path, true);
  try {
    assert.deepEqual(reopened.pending().map(event => event.eventId), [acceptedId]);
    const history = reopened.rejections();
    assert.equal(history.count, 14);
    assert.equal(history.events.length, 10);
    assert.equal(history.events[0]?.type, "retire");
    assert.equal(history.events[1]?.eventId, rejectedIds.at(-1));
    assert.equal(reopened.get(id)?.helpedCount, 1);
    assert.equal(reopened.get(id)?.retiredReason, "Outdated");
    assert.equal(reopened.mutate({ type: "outcome", id, outcome: "helped" }, rejectedIds[0]), "REJECTED_EVENT_ID");
  } finally {
    reopened.close();
  }
});
