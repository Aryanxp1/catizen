import assert from "node:assert/strict";
import test from "node:test";
import { classifyFixMechanism, compatibleFixMechanism, compareKnownResolutions } from "../src/fix-mechanism.ts";

const examples = [
  { family: "async-concurrency", mechanism: "repeated-work", symptom: "Concurrent reads trigger duplicate background refresh requests." },
  { family: "async-concurrency", mechanism: "obsolete-completion", symptom: "An obsolete request completes after invalidation and overwrites fresh state." },
  { family: "async-concurrency", mechanism: "cancelled-work", symptom: "A pre-aborted task still invokes its callback instead of rejecting." },
  { family: "auth-session", mechanism: "expired-session", symptom: "An expired session token is not refreshed before retry." },
  { family: "auth-session", mechanism: "authorization-bypass", symptom: "A missing tenant scope check permits cross-tenant access." },
  { family: "auth-session", mechanism: "csrf-cookie", symptom: "The SameSite cookie policy rejects the cross-site request." },
  { family: "db-transaction", mechanism: "deadlock-serialization", symptom: "Serialization failures leave transactions without a retry." },
  { family: "db-transaction", mechanism: "connection-pool-leak", symptom: "Database connections are not released and the pool is exhausted." },
  { family: "db-transaction", mechanism: "query-n-plus-one", symptom: "The endpoint issues N+1 queries for each row." },
  { family: "resource-lifecycle", mechanism: "handle-listener-leak", symptom: "An event listener leak accumulates after each reload." },
  { family: "resource-lifecycle", mechanism: "use-after-close", symptom: "The writer tries to write to a closed stream." },
  { family: "serialization-parsing", mechanism: "timezone-date-drift", symptom: "UTC date parsing shifts the date across daylight saving time." },
  { family: "serialization-parsing", mechanism: "encoding-escaping", symptom: "UTF-8 CSV escaping truncates non-ASCII characters." },
  { family: "build-config", mechanism: "module-resolution", symptom: "The ESM import cannot resolve the CommonJS export." },
  { family: "build-config", mechanism: "env-path-config", symptom: "A missing environment variable leaves a relative path based on cwd." },
] as const;

test("classifies every supported bug family and mechanism", () => {
  for (const example of examples) {
    assert.deepEqual(classifyFixMechanism({ symptom: example.symptom }), {
      family: example.family,
      mechanism: example.mechanism,
    }, example.symptom);
  }
});

test("compatibleFixMechanism accepts the same mechanism and rejects different mechanisms and families", () => {
  for (const example of examples) {
    const compatible = compatibleFixMechanism({ symptom: example.symptom });
    assert.equal(compatible({ symptom: example.symptom }), true, example.symptom);
    for (const other of examples) {
      assert.equal(compatible({ symptom: other.symptom }), other === example, `${example.mechanism} vs ${other.mechanism}`);
    }
  }
});

test("unclassified queries and candidates retain the compatibility pass-through", () => {
  const unknown = { symptom: "The dashboard looks unusual." };
  assert.equal(classifyFixMechanism(unknown), undefined);
  assert.equal(compatibleFixMechanism(unknown)({ symptom: examples[0].symptom }), true);
  assert.equal(compatibleFixMechanism({ symptom: examples[0].symptom })(unknown), true);
});

test("a clear symptom takes precedence over noisy context and root cause", () => {
  const query = {
    symptom: "A pre-aborted task still invokes its callback instead of rejecting.",
    context: "The database has N+1 queries and the auth token expires.",
    rootCause: "A missing tenant scope check permits cross-tenant access.",
  };
  assert.deepEqual(classifyFixMechanism(query), { family: "async-concurrency", mechanism: "cancelled-work" });
  assert.equal(compatibleFixMechanism(query)({ symptom: examples[2].symptom }), true);
  assert.equal(compatibleFixMechanism(query)({ symptom: examples[4].symptom }), false);
});

test("unclassified symptoms can still be identified from combined details", () => {
  assert.deepEqual(classifyFixMechanism({
    symptom: "Authentication sometimes fails.",
    context: "The request is rejected by the SameSite cookie policy.",
  }), { family: "auth-session", mechanism: "csrf-cookie" });
});

test("known resolution comparison separates added safeguards", () => {
  const base = {
    symptom: "Repeated stale reads invoke duplicate background loader refreshes instead of coalescing the pending refresh.",
    rootCause: "Background reload calls were not deduplicated.",
    resolution: "Track each in-flight refresh in a per-key map and remove the entry in finally when it settles.",
  };
  const safeguards = [
    "Add a 2s timeout.", "Use an AbortSignal and cancel obsolete work.", "Check the generation and discard late results.",
    "Invalidate the entry on expiry.", "Retry with backoff and jitter.", "Throttle refreshes with a rate limit.",
    "Set a concurrency limit.", "Use an idempotency key.", "Use transaction isolation and an advisory lock.",
    "Keep the cache bounded with LRU and TTL eviction.",
  ];
  for (const safeguard of safeguards) {
    assert.equal(compareKnownResolutions(base, { ...base, resolution: `${base.resolution} ${safeguard}` }), "distinct", safeguard);
  }
});

test("equivalent plain cancellation and cleanup resolutions coalesce across project wording", () => {
  const cancelledA = {
    symptom: "A pre-aborted task still invokes its callback instead of rejecting.",
    resolution: "Check AbortSignal.aborted before enqueueing the task.",
  };
  const cancelledB = {
    symptom: "An already aborted task runs before it can be cancelled.",
    resolution: "Before queue execution, return immediately when the AbortSignal is already aborted.",
  };
  assert.equal(compareKnownResolutions(cancelledA, cancelledB), "equivalent");

  const cleanupA = {
    symptom: "An event listener leak accumulates after each reload.",
    resolution: "Remove the listener in finally when the operation finishes.",
  };
  const cleanupB = {
    symptom: "Repeated subscriptions leak event listeners.",
    resolution: "Dispose the listener during component cleanup.",
  };
  assert.equal(compareKnownResolutions(cleanupA, cleanupB), "equivalent");
  assert.equal(compareKnownResolutions(cleanupA, { ...cleanupB, resolution: `${cleanupB.resolution} with a bounded TTL eviction policy.` }), "distinct");

  const cancelledWithCancelWord = {
    symptom: "A pre-aborted task still invokes its callback instead of rejecting.",
    resolution: "Reject cancelled tasks when signal.aborted is true before enqueueing.",
  };
  assert.equal(compareKnownResolutions(cancelledA, cancelledWithCancelWord), "equivalent");
});

test("domain specificity and clear-after-pending obsolete completions classify accurately", () => {
  assert.deepEqual(
    classifyFixMechanism({ symptom: "Stale session token causes API request authentication failure." }),
    { family: "auth-session", mechanism: "expired-session" },
  );
  assert.deepEqual(
    classifyFixMechanism({ symptom: "A pending cold load writes into the cache after clear(env)." }),
    { family: "async-concurrency", mechanism: "obsolete-completion" },
  );
});
