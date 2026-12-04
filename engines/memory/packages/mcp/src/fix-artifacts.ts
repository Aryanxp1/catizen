import { digestJson, type VaccineManifest } from "@catizen/protocol";
import * as z from "zod/v4";
import { buildFailureFingerprint } from "./fix-applicability.ts";
import { classifyFixMechanism } from "./fix-mechanism.ts";
import { findRepairTemplate, listRepairTemplates, templateIdForMechanism, type RepairTemplate } from "./repair-templates.ts";

export const evidenceLevelSchema = z.enum([
  "agent-reported",
  "reproduced",
  "independently-verified",
  "vaccine-qualified",
]);

export type EvidenceLevel = z.infer<typeof evidenceLevelSchema>;

const digestString = z.string().regex(/^sha256:[a-f0-9]{64}$/);

export const artifactApplicabilitySchema = z.object({
  requires: z.array(z.string()),
  excludes: z.array(z.string()).optional(),
  dependencies: z.array(z.string()).optional(),
});

export const artifactDiagnosisSchema = z.object({
  mechanism: z.string(),
  summary: z.string(),
});

export const artifactVerificationSchema = z.object({
  check: z.string(),
  command: z.string().optional(),
  expectedOutcome: z.literal("passed"),
  reproducible: z.boolean().optional(),
});

export const artifactRepairPlanSchema = z.object({
  strategy: z.string(),
  targetSymbols: z.array(z.string()).optional(),
  preconditions: z.array(z.string()),
  constraints: z.array(z.string()),
  templateId: z.string().optional(),
  templateVersion: z.string().optional(),
});

export const artifactEvidenceSchema = z.object({
  level: evidenceLevelSchema,
  sourceRevision: z.string().optional(),
  adapterDigest: digestString.optional(),
  manifestDigest: digestString.optional(),
  digest: digestString,
});

export const repairArtifactPayloadSchema = z.object({
  failureFamily: z.string(),
  mechanism: z.string(),
  vaccineDigest: digestString.optional(),
  applicability: artifactApplicabilitySchema,
  diagnosis: artifactDiagnosisSchema,
  verification: artifactVerificationSchema,
  repairPlan: artifactRepairPlanSchema,
  evidence: artifactEvidenceSchema,
});

export const repairArtifactSchema = z.object({
  id: z.string().optional(),
  title: z.string(),
  symptom: z.string(),
  context: z.string(),
  rootCause: z.string().optional(),
  resolution: z.string(),
  verification: z.object({ check: z.string(), outcome: z.literal("passed") }),
  evidenceLevel: evidenceLevelSchema,
  artifact: repairArtifactPayloadSchema.optional(),
});

export type RepairArtifactPayload = z.infer<typeof repairArtifactPayloadSchema>;
export type RepairArtifact = z.infer<typeof repairArtifactSchema>;

export type DeterministicTemplate = {
  id: string;
  version?: string;
  matches: ReadonlyArray<{ failureFamily: string; mechanism: string }>;
  strategy: string;
  constraints: string[];
  guidance: string;
};

const legacyTemplates: readonly DeterministicTemplate[] = [
  {
    id: "in-flight-dedupe",
    matches: [{ failureFamily: "async-concurrency", mechanism: "repeated-work" }],
    strategy: "Track in-flight work per key and coalesce duplicate calls until the pending operation settles.",
    constraints: [
      "Preserve single-flight semantics per key",
      "Remove the tracking entry in finally",
      "Do not change the public result shape",
    ],
    guidance:
      "In {file}, wrap the work started by {symbol} with a per-key in-flight map: reuse the pending promise and delete the entry in finally.",
  },
  {
    id: "pre-aborted-signal-guard",
    matches: [{ failureFamily: "async-concurrency", mechanism: "cancelled-work" }],
    strategy: "Reject or return early when the AbortSignal is already aborted before enqueueing work.",
    constraints: [
      "Check signal.aborted before enqueue or execution",
      "Preserve existing cancellation error shape",
      "Do not start side effects for aborted work",
    ],
    guidance:
      "In {file}, guard {symbol}: if the AbortSignal is already aborted, return or reject before scheduling the callback.",
  },
  {
    id: "generation-stale-discard",
    matches: [{ failureFamily: "async-concurrency", mechanism: "obsolete-completion" }],
    strategy: "Capture a generation and discard completions that belong to a superseded request.",
    constraints: [
      "Bump the generation on invalidation",
      "Compare the captured generation before publishing results",
      "Never apply stale completions to fresh state",
    ],
    guidance:
      "In {file}, have {symbol} capture the current generation and drop its result unless the generation is still current.",
  },
  {
    id: "try-finally-resource-release",
    matches: [
      { failureFamily: "db-transaction", mechanism: "connection-pool-leak" },
      { failureFamily: "resource-lifecycle", mechanism: "handle-listener-leak" },
    ],
    strategy: "Release the connection or handle in a finally block so every exit path restores the resource.",
    constraints: [
      "Release on success and failure paths",
      "Do not double-release shared resources",
      "Keep the release ordered after all work on the resource",
    ],
    guidance:
      "In {file}, wrap {symbol} in try/finally and release the connection or handle in the finally block.",
  },
];

export const deterministicTemplates: readonly DeterministicTemplate[] = [
  ...legacyTemplates,
  ...listRepairTemplates().map(template => ({
    id: template.id,
    version: template.version,
    matches: [{ failureFamily: template.family, mechanism: template.mechanism }],
    strategy: template.strategy,
    constraints: template.constraints,
    guidance: template.guidance,
  })),
];

export function findTemplate(templateId: string): DeterministicTemplate | undefined {
  return deterministicTemplates.find(template => template.id === templateId)
    ?? (findRepairTemplate(templateId) ? deterministicTemplates.find(template => template.id === templateId) : undefined);
}

export function listTemplates(): readonly DeterministicTemplate[] { return deterministicTemplates; }

export function templateIdFor(failureFamily: string, mechanism: string): string | undefined {
  return deterministicTemplates.find(template =>
    template.matches.some(match => match.failureFamily === failureFamily && match.mechanism === mechanism),
  )?.id ?? templateIdForMechanism(failureFamily, mechanism);
}

const FAMILY_CONSTRAINTS: Record<string, readonly string[]> = {
  "async-concurrency": ["Preserve cancellation and ordering semantics", "Avoid unbounded tracking state"],
  "db-transaction": ["Keep writes inside a single transaction", "Release resources on every exit path"],
  "resource-lifecycle": ["Release handles on every exit path", "Do not change external lifecycle guarantees"],
  "auth-session": ["Preserve authorization boundaries", "Do not widen scope or tenancy"],
  "serialization-parsing": ["Preserve wire format compatibility", "Handle malformed input safely"],
  "build-config": ["Keep module resolution deterministic", "Do not rely on ambient cwd"],
  general: ["Preserve observable behavior", "Keep the change minimal"],
};

function defaultConstraints(family: string): string[] {
  return [...(FAMILY_CONSTRAINTS[family] ?? FAMILY_CONSTRAINTS.general ?? [])];
}

function summarize(value: string, max = 240): string {
  const first = value.split(/[.\n]/)[0]?.trim() || value.trim();
  return first.length <= max ? first : `${first.slice(0, max - 3)}...`;
}

function truncate(value: string, max: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 3)}...`;
}

export type UpgradeFixInput = {
  id?: string;
  title: string;
  symptom: string;
  context: string;
  rootCause?: string;
  resolution: string;
  verification: { check: string; outcome: "passed" };
};

export type UpgradeOptions = {
  vaccineManifest?: VaccineManifest;
  evidenceLevel?: EvidenceLevel;
  sourceRevision?: string;
};

export function upgradeFixToArtifact(fix: UpgradeFixInput, options: UpgradeOptions = {}): RepairArtifact {
  const mechanism = classifyFixMechanism({
    symptom: fix.symptom,
    context: fix.context,
    ...(fix.rootCause ? { rootCause: fix.rootCause } : {}),
  }) ?? { family: "general", mechanism: "general" };

  const fingerprint = buildFailureFingerprint({
    symptom: fix.symptom,
    context: fix.context,
    ...(fix.rootCause ? { rootCause: fix.rootCause } : {}),
    resolution: fix.resolution,
  });

  const templateId = templateIdFor(mechanism.family, mechanism.mechanism);
  const template = templateId ? findTemplate(templateId) : undefined;
  const requires = [...new Set([mechanism.family, ...fingerprint.dependencies, ...fingerprint.frameworks])];
  const vaccineDigest = options.vaccineManifest ? digestJson(options.vaccineManifest) : undefined;
  const evidenceLevel = options.evidenceLevel ?? "agent-reported";

  const evidenceBase = {
    level: evidenceLevel,
    ...(options.sourceRevision ? { sourceRevision: options.sourceRevision } : {}),
    ...(vaccineDigest ? { manifestDigest: vaccineDigest } : {}),
  };

  const artifactCore = {
    failureFamily: mechanism.family,
    mechanism: mechanism.mechanism,
    ...(vaccineDigest ? { vaccineDigest } : {}),
    applicability: {
      requires,
      ...(fingerprint.negatedSignals.length ? { excludes: fingerprint.negatedSignals } : {}),
      ...(fingerprint.dependencies.length ? { dependencies: fingerprint.dependencies } : {}),
    },
    diagnosis: {
      mechanism: mechanism.mechanism,
      summary: summarize(fix.rootCause ?? fix.symptom),
    },
    verification: {
      check: fix.verification.check,
      expectedOutcome: "passed" as const,
      reproducible: true,
    },
    repairPlan: {
      strategy: template?.strategy ?? summarize(fix.resolution),
      preconditions: requires.length ? requires.map(value => `Requires ${value}`) : ["Preserve existing behavior"],
      constraints: template?.constraints ?? defaultConstraints(mechanism.family),
      ...(templateId ? { templateId } : {}),
      ...(template?.version ? { templateVersion: template.version } : {}),
    },
    evidence: evidenceBase,
  };

  const digest = digestJson({
    fix: {
      id: fix.id ?? null,
      title: fix.title,
      symptom: fix.symptom,
      context: fix.context,
      rootCause: fix.rootCause ?? null,
      resolution: fix.resolution,
      verification: fix.verification,
    },
    evidenceLevel,
    artifact: artifactCore,
  });

  return {
    ...(fix.id ? { id: fix.id } : {}),
    title: fix.title,
    symptom: fix.symptom,
    context: fix.context,
    ...(fix.rootCause ? { rootCause: fix.rootCause } : {}),
    resolution: fix.resolution,
    verification: fix.verification,
    evidenceLevel,
    artifact: {
      ...artifactCore,
      evidence: { ...evidenceBase, digest },
    },
  };
}

export function formatCompactArtifact(artifact: RepairArtifact): string {
  const payload = artifact.artifact;
  const lines = payload
    ? [
        `failure: ${payload.failureFamily}`,
        `mechanism: ${payload.mechanism}`,
        `strategy: ${truncate(payload.repairPlan.strategy, 160)}`,
        `constraints: ${truncate(payload.repairPlan.constraints.join("; "), 120)}`,
        `verify: ${truncate(payload.verification.check, 100)}`,
        `evidence: ${payload.evidence.level}`,
        ...(payload.repairPlan.templateId ? [`template: ${payload.repairPlan.templateId}`] : []),
      ]
    : [
        "failure: general",
        "mechanism: general",
        `strategy: ${truncate(artifact.resolution, 160)}`,
        `verify: ${truncate(artifact.verification.check, 100)}`,
        `evidence: ${artifact.evidenceLevel}`,
      ];

  const text = lines.join("\n");
  return text.length <= 600 ? text : `${text.slice(0, 597)}...`;
}

export function qualifyEvidenceLevel(evidence: {
  reproduced?: boolean;
  isolatedVerification?: boolean;
  vaccineDigest?: string;
}): EvidenceLevel {
  if (evidence.vaccineDigest) return "vaccine-qualified";
  if (evidence.isolatedVerification) return "independently-verified";
  if (evidence.reproduced) return "reproduced";
  return "agent-reported";
}
