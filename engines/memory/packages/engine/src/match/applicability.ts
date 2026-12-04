import type { VaccineManifest } from "@catizen/protocol";
import { MatchInputError } from "./errors.ts";
import type {
  ApplicabilityDecision,
  ApplicabilityEvidence,
  RequirementDecision,
} from "./types.ts";

export interface AssessApplicabilityInput {
  manifest: Pick<VaccineManifest, "prerequisites" | "exclusions">;
  evidence: readonly ApplicabilityEvidence[];
}

/**
 * Decide applicability separately from retrieval. A missing or ambiguous
 * requirement yields UNKNOWN so callers can abstain instead of guessing.
 */
export function assessApplicability(input: AssessApplicabilityInput): ApplicabilityDecision {
  const evidenceIds = new Set<string>();
  for (const evidence of input.evidence) {
    if (evidence.id.trim().length === 0) {
      throw new MatchInputError("Applicability evidence id must not be empty");
    }
    if (evidenceIds.has(evidence.id)) {
      throw new MatchInputError(`Duplicate applicability evidence id: ${evidence.id}`);
    }
    if (evidence.text.trim().length === 0) {
      throw new MatchInputError(`Applicability evidence ${evidence.id} has no text`);
    }
    evidenceIds.add(evidence.id);
  }

  if (input.manifest.prerequisites.length === 0) {
    return {
      decision: "UNKNOWN",
      reason: "NO_PREREQUISITES",
      evidence: [],
      requirements: [],
    };
  }

  const requirements: RequirementDecision[] = [
    ...input.manifest.prerequisites.map((requirement) =>
      decideRequirement(requirement, "prerequisite", input.evidence)),
    ...input.manifest.exclusions.map((requirement) =>
      decideRequirement(requirement, "exclusion", input.evidence)),
  ];
  const cited = unique(requirements.flatMap((requirement) => requirement.evidence));
  const failed = requirements.find((requirement) =>
    requirement.kind === "prerequisite" && requirement.decision === "NO");
  if (failed !== undefined) {
    return {
      decision: "NO",
      reason: `PREREQUISITE_NOT_SATISFIED: ${failed.requirement}`,
      evidence: cited,
      requirements,
    };
  }

  const triggered = requirements.find((requirement) =>
    requirement.kind === "exclusion" && requirement.decision === "YES");
  if (triggered !== undefined) {
    return {
      decision: "NO",
      reason: `EXCLUSION_APPLIES: ${triggered.requirement}`,
      evidence: cited,
      requirements,
    };
  }

  const open = requirements.filter((requirement) => requirement.decision === "UNKNOWN");
  if (open.length > 0) {
    return {
      decision: "UNKNOWN",
      reason: `INSUFFICIENT_EVIDENCE: ${open.map((requirement) => requirement.requirement).join("; ")}`,
      evidence: cited,
      requirements,
    };
  }

  return {
    decision: "YES",
    evidence: cited,
    requirements,
  };
}

function decideRequirement(
  requirement: string,
  kind: "prerequisite" | "exclusion",
  evidence: readonly ApplicabilityEvidence[],
): RequirementDecision {
  const supporting: string[] = [];
  const refuting: string[] = [];
  for (const entry of evidence) {
    if (entry.refutes?.includes(requirement) === true) refuting.push(entry.id);
    if (entry.supports?.includes(requirement) === true) supporting.push(entry.id);
  }

  if (supporting.length > 0 && refuting.length > 0) {
    return {
      requirement,
      kind,
      decision: "UNKNOWN",
      evidence: unique([...supporting, ...refuting]),
      reason: "CONTRADICTORY_EVIDENCE",
    };
  }
  if (refuting.length > 0) {
    return {
      requirement,
      kind,
      decision: "NO",
      evidence: unique(refuting),
      reason: "EVIDENCE_REFUTES",
    };
  }
  if (supporting.length > 0) {
    return {
      requirement,
      kind,
      decision: "YES",
      evidence: unique(supporting),
      reason: "EVIDENCE_SUPPORTS",
    };
  }

  return {
    requirement,
    kind,
    decision: "UNKNOWN",
    evidence: [],
    reason: "INSUFFICIENT_EVIDENCE",
  };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
