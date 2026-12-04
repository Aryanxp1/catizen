import type {
  CandidateDoc,
  EmbedOptions,
  Provenance,
  RankedDoc,
  RerankOptions,
} from "@catizen/inference";
import type { EvidenceChunk } from "@catizen/indexer";
import { parseManifest } from "@catizen/protocol";
import type { VaccineManifest } from "@catizen/protocol";
import type { MatchInferenceDriver } from "../src/index.ts";

interface ManifestInput {
  id: string;
  title?: string;
  contract: string;
  failureFamily?: VaccineManifest["failure_family"];
  prerequisites: string[];
  exclusions?: string[];
  version?: string;
}

export function makeManifest(input: ManifestInput): VaccineManifest {
  return parseManifest({
    schema_version: 1,
    id: input.id,
    version: input.version ?? "1.0.0",
    title: input.title ?? input.id,
    failure_family: input.failureFamily ?? "stale_completion",
    contract: input.contract,
    prerequisites: input.prerequisites,
    exclusions: input.exclusions ?? [],
    operations: [{ name: "observe", args: [], returns: "string" }],
    experiment: [{ id: "observed", op: "observe", args: [] }],
    oracle: { op: "eq", left: { ref: "observed" }, right: "ok" },
    controls: [{
      id: "control",
      experiment: [{ id: "observed", op: "observe", args: [] }],
      oracle: { op: "eq", left: { ref: "observed" }, right: "ok" },
    }],
    mutations: [],
    limits: { max_steps: 2, timeout_ms: 1_000 },
    provenance: {
      source_url: "https://example.test/synthetic-fixture",
      buggy_sha: "a".repeat(40),
      fixed_sha: "b".repeat(40),
      license: "MIT",
      attribution: "Synthetic engine fixture",
    },
  });
}

export function makeChunk(
  input: Pick<EvidenceChunk, "id" | "path" | "symbol" | "kind" | "excerpt"> &
    Partial<EvidenceChunk>,
): EvidenceChunk {
  return {
    repoId: "fixture",
    commit: "c".repeat(40),
    startLine: 1,
    endLine: 1,
    contentHash: "d".repeat(64),
    language: "typescript",
    exported: true,
    ...input,
  };
}

export function vector(...values: number[]): Float32Array {
  return new Float32Array(values);
}

export function fakeProvenance(
  operation: Provenance["operation"],
  modelId = "fake-model",
): Provenance {
  return {
    provider: "sie",
    operation,
    modelId,
    latencyMs: 0,
    requestId: "fake-request",
    inputDigest: "0".repeat(64),
    usage: null,
    cacheHit: false,
    attempts: 1,
  };
}

export function rankedDoc(
  id: string,
  index: number,
  score: number,
  rank: number,
): RankedDoc {
  return {
    index,
    id,
    score,
    rank,
    provenance: fakeProvenance("rerank"),
  };
}

export type EmbedImpl = (
  texts: readonly string[],
  options?: EmbedOptions,
) => readonly Float32Array[];

export type RerankImpl = (
  query: string,
  docs: readonly CandidateDoc[],
  options?: RerankOptions,
) => readonly RankedDoc[];

export class FakeDriver implements MatchInferenceDriver {
  readonly embedCalls: Array<{
    texts: readonly string[];
    mode: "dense";
    options?: EmbedOptions;
  }> = [];
  readonly rerankCalls: Array<{
    query: string;
    docs: readonly CandidateDoc[];
    options?: RerankOptions;
  }> = [];
  embedImpl: EmbedImpl | null = null;
  rerankImpl: RerankImpl | null = null;

  async embed(
    texts: readonly string[],
    mode: "dense",
    options?: EmbedOptions,
  ): Promise<{ vectors: readonly Float32Array[] }> {
    this.embedCalls.push({ texts, mode, options });
    const vectors = this.embedImpl === null
      ? texts.map(vocabularyVector)
      : this.embedImpl(texts, options);
    if (vectors.length !== texts.length) {
      throw new Error(`Fake driver produced ${vectors.length} vectors for ${texts.length} texts`);
    }
    return { vectors };
  }

  async rerank(
    query: string,
    docs: readonly CandidateDoc[],
    options?: RerankOptions,
  ): Promise<readonly RankedDoc[]> {
    this.rerankCalls.push({ query, docs, options });
    if (this.rerankImpl !== null) return this.rerankImpl(query, docs, options);
    return docs.map((doc, index) =>
      rankedDoc(doc.id ?? `doc-${index}`, index, docs.length - index, index));
  }
}

function vocabularyVector(text: string): Float32Array {
  const lower = text.toLowerCase();
  return vector(
    lower.includes("latest") ? 1 : 0,
    lower.includes("queue") || lower.includes("abort") ? 1 : 0,
    lower.includes("memo") || lower.includes("cache") ? 1 : 0,
  );
}
