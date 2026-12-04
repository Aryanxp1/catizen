import type { EvidenceChunk, RepositorySnapshot } from "@catizen/indexer";
import { digestJson, type VaccineManifest } from "@catizen/protocol";
import { MatchInputError } from "./errors.ts";
import { rankDocuments, resolveMatchLimits } from "./retrieval.ts";
import type {
  MatchDocument,
  MatchFilters,
  MatchInferenceDriver,
  MatchOptions,
  MatchResult,
  RepositoryCapability,
} from "./types.ts";

export function vaccineKey(manifest: VaccineManifest): string {
  return `${manifest.id}@${manifest.version}`;
}

export function vaccineQuery(manifest: VaccineManifest): string {
  return [
    manifest.title,
    manifest.contract,
    manifest.failure_family,
    ...manifest.prerequisites,
    ...manifest.exclusions,
    ...manifest.operations.map((operation) =>
      `${operation.name}(${operation.args.join(", ")}) returns ${operation.returns}`),
  ].join(". ");
}

export function capabilityQuery(
  capability: EvidenceChunk | RepositoryCapability,
): { id: string | null; text: string } {
  if ("excerpt" in capability) {
    return {
      id: capability.id,
      text: [capability.symbol, capability.path, capability.excerpt].join("\n"),
    };
  }
  if (capability.text.trim().length === 0) {
    throw new MatchInputError("Capability query text must not be empty");
  }
  return { id: capability.id ?? null, text: capability.text };
}

export function vaccineDocument(manifest: VaccineManifest): MatchDocument {
  return {
    id: vaccineKey(manifest),
    kind: "vaccine",
    text: [
      manifest.title,
      manifest.contract,
      `Failure family: ${manifest.failure_family}`,
      `Prerequisites: ${manifest.prerequisites.join(". ")}`,
      ...(manifest.exclusions.length === 0 ? [] : [`Exclusions: ${manifest.exclusions.join(". ")}`]),
      `Operations: ${manifest.operations.map((operation) =>
        `${operation.name}(${operation.args.join(", ")})`).join(" ")}`,
      manifest.provenance.source_url,
    ].join("\n"),
    digest: digestJson(manifest),
    manifest,
  };
}

export function buildVaccineDocuments(
  manifests: readonly VaccineManifest[],
  filters: MatchFilters = {},
): MatchDocument[] {
  const revoked = new Set(filters.revoked ?? []);
  const families = filters.failureFamilies === undefined
    ? null
    : new Set(filters.failureFamilies);
  const ids = new Set<string>();
  const documents: MatchDocument[] = [];

  for (const manifest of manifests) {
    if (families !== null && !families.has(manifest.failure_family)) continue;
    const key = vaccineKey(manifest);
    if (revoked.has(key) || revoked.has(manifest.id)) continue;
    if (filters.allowVaccine !== undefined && !filters.allowVaccine(manifest)) continue;
    if (ids.has(key)) throw new MatchInputError(`Duplicate vaccine candidate: ${key}`);
    ids.add(key);
    documents.push(vaccineDocument(manifest));
  }
  return documents;
}

export function buildCapabilityDocuments(
  snapshot: Pick<RepositorySnapshot, "chunks">,
  filters: MatchFilters = {},
): MatchDocument[] {
  const languages = filters.languages === undefined
    ? null
    : new Set<string>(filters.languages);
  const ids = new Set<string>();
  const documents: MatchDocument[] = [];

  for (const chunk of snapshot.chunks) {
    if (languages !== null && chunk.language !== "markdown" && !languages.has(chunk.language)) {
      continue;
    }
    if (filters.allowChunk !== undefined && !filters.allowChunk(chunk)) continue;
    if (ids.has(chunk.id)) throw new MatchInputError(`Duplicate capability chunk: ${chunk.id}`);
    ids.add(chunk.id);
    documents.push({
      id: chunk.id,
      kind: chunk.kind,
      text: [chunk.symbol, chunk.path, chunk.excerpt].join("\n"),
      chunk,
    });
  }
  return documents;
}

export interface MatchRepositoryToVaccinesInput {
  capability: EvidenceChunk | RepositoryCapability;
  manifests: readonly VaccineManifest[];
  inference?: MatchInferenceDriver;
  filters?: MatchFilters;
  options?: MatchOptions;
}

export async function matchRepositoryToVaccines(
  input: MatchRepositoryToVaccinesInput,
): Promise<MatchResult> {
  const query = capabilityQuery(input.capability);
  const limits = resolveMatchLimits(input.options?.limits);
  const documents = buildVaccineDocuments(input.manifests, input.filters);
  const candidates = await rankDocuments(
    query,
    documents,
    input.inference,
    { ...input.options, limits },
  );
  return {
    direction: "repository-to-vaccine",
    query,
    candidates,
    shortlist: candidates.slice(0, limits.shortlistSize),
    limits,
  };
}

export async function planProtection(task: string, manifests: readonly VaccineManifest[]) {
  const { shortlist } = await matchRepositoryToVaccines({ capability: { text: task }, manifests });
  return {
    suggestions: shortlist.map(({ manifest, digest, rank }) => ({
      id: manifest?.id, title: manifest?.title, digest, rank, review: "APPLICABILITY_REQUIRED" as const,
    })),
  };
}

export interface MatchVaccineToRepositoryInput {
  manifest: VaccineManifest;
  snapshot: Pick<RepositorySnapshot, "chunks">;
  inference?: MatchInferenceDriver;
  filters?: MatchFilters;
  options?: MatchOptions;
}

export async function matchVaccineToRepository(
  input: MatchVaccineToRepositoryInput,
): Promise<MatchResult> {
  const query = { id: vaccineKey(input.manifest), text: vaccineQuery(input.manifest) };
  // Local lexical scans can cover larger snapshots without increasing the SIE embedding budget.
  const lexicalLimit = input.inference ? {} : { maxDocuments: 20_000 };
  const limits = resolveMatchLimits({ ...lexicalLimit, ...input.options?.limits });
  const documents = buildCapabilityDocuments(input.snapshot, input.filters);
  const candidates = await rankDocuments(
    query,
    documents,
    input.inference,
    { ...input.options, limits },
  );
  return {
    direction: "vaccine-to-repository",
    query,
    candidates,
    shortlist: candidates.slice(0, limits.shortlistSize),
    limits,
  };
}
