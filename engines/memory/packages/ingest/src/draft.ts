import { digestJson, parseManifest } from "@catizen/protocol";
import type { VaccineManifest } from "@catizen/protocol";
import type { InferenceClient } from "@catizen/inference";
import { resolveSourceHistory } from "./history.ts";
import { extractSourceClaims, readSource } from "./source.ts";
import type { SourceEvidence } from "./source.ts";

function citation(source: SourceEvidence, field: string, span: string, start: number) {
  return {
    field, span, sourceUrl: source.sourceUrl, sourceDigest: source.evidenceDigest,
    start, end: start + span.length,
  };
}

function cancellationProposal(source: SourceEvidence) {
  const candidates = [];
  let inCode = false;
  let start = source.title.length + 2;
  for (const line of source.excerpt.split("\n")) {
    const span = line.trim();
    if (/^(?:```|~~~)/.test(span)) inCode = !inCode;
    else if (!inCode && span) candidates.push({ span, start: start + line.indexOf(span) });
    start += line.length + 1;
  }
  const trigger = candidates.find(({ span }) => /\balready[- ]aborted\b/i.test(span) &&
    /\b(?:queue(?:d)?|at capacity)\b/i.test(span));
  const expected = candidates.find(({ span }) => /\breject(?:s)? with\b/i.test(span) && /\bAbortError\b/.test(span));
  const observed = candidates.find(({ span }) => /\b(?:never settles|remains pending)\b/i.test(span));
  if (!trigger || !expected || !observed) return null;

  // shortcut: one conservative family recipe until another source-backed schedule is reviewed.
  const plan = {
    title: "Already-aborted queued work settles",
    failure_family: "queued_cancellation",
    contract: "Adding already-aborted work while the queue is occupied rejects with AbortError.",
    prerequisites: ["The queue can be occupied and accepts an abort signal for each pending task."],
    exclusions: ["Cancellation of work already running."],
    operations: [
      { name: "occupy", args: [], returns: "void" },
      { name: "enqueue", args: ["boolean"], returns: "void" },
      { name: "release", args: [], returns: "void" },
      { name: "observe", args: [], returns: "string" },
    ],
    experiment: [
      { id: "block", op: "occupy", args: [] },
      { id: "add", op: "enqueue", args: [true] },
      { id: "drain", op: "settle", args: [] },
      { id: "outcome", op: "observe", args: [] },
      { id: "unblock", op: "release", args: [] },
    ],
    oracle: { op: "eq", left: { ref: "outcome" }, right: "AbortError" },
    controls: [{
      id: "ordinaryQueuedWork",
      experiment: [
        { id: "block", op: "occupy", args: [] },
        { id: "add", op: "enqueue", args: [false] },
        { id: "unblock", op: "release", args: [] },
        { id: "drain", op: "settle", args: [] },
        { id: "outcome", op: "observe", args: [] },
      ],
      oracle: { op: "eq", left: { ref: "outcome" }, right: "control-queued-value" },
    }],
    limits: { max_steps: 8, timeout_ms: 2000 },
  } satisfies Omit<VaccineManifest, "schema_version" | "id" | "version" | "provenance" | "mutations" | "parent_digest">;
  return {
    plan,
    claims: [
      citation(source, "trigger", trigger.span, trigger.start),
      citation(source, "expected", expected.span, expected.start),
      citation(source, "observed", observed.span, observed.start),
    ],
  };
}

export async function importDraft(reference: string, options: {
  request?: typeof fetch;
  inference?: Pick<InferenceClient, "extract">;
} = {}) {
  const request = options.request ?? fetch;
  const input = await readSource(reference, request);
  const { source } = input;
  const { sources, files, gaps, revisions } = await resolveSourceHistory(input, request);
  const proposal = cancellationProposal(source);
  const claims = [...(proposal?.claims ?? [])];
  const extracted = options.inference ? await extractSourceClaims(source, options.inference) : null;
  if (extracted) {
    const text = `${source.title}\n\n${source.excerpt}`;
    for (const { field, span } of extracted.claims) {
      const start = text.indexOf(span);
      if (!claims.some(claim => claim.field === field && claim.start === start && claim.span === span)) {
        claims.push(citation(source, field, span, start));
      }
    }
  }

  if (source.excerptTruncated) gaps.push("SOURCE_EXCERPT_TRUNCATED");
  if (!proposal) gaps.push("NO_SUPPORTED_SCHEDULE");
  return {
    draft: {
      status: "UNQUALIFIED" as const,
      sourceUrl: source.sourceUrl,
      proposal: proposal?.plan ?? null,
      assumptions: proposal ? [
        "The proposed operation mapping, control outcome and settle window need replay calibration.",
        "The pre-merge and fix candidates must reproduce the reported fail/pass behavior.",
      ] : [],
      gaps,
    },
    evidence: { sources, revisions, files, claims, extraction: extracted?.provenance ?? null },
  };
}

export function draftFromManifest(input: unknown) {
  const manifest = parseManifest(input);
  return {
    draft: { status: "UNQUALIFIED" as const, sourceUrl: manifest.provenance.source_url, manifest },
    evidence: {
      manifestDigest: digestJson(manifest),
      revisions: {
        base: manifest.provenance.buggy_sha,
        fix: manifest.provenance.fixed_sha ?? null,
        basis: "DECLARED_MANIFEST" as const,
      },
    },
  };
}
