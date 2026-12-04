import type { EmbedOptions, RerankOptions } from "@catizen/inference";
import { MatchInputError } from "./errors.ts";
import { tokenize } from "./text.ts";
import { DEFAULT_MATCH_LIMITS } from "./types.ts";
import type {
  MatchCandidate,
  MatchDocument,
  MatchInferenceDriver,
  MatchLimits,
  MatchOptions,
} from "./types.ts";

const BM25_K1 = 1.2;
const BM25_B = 0.75;

const LIMIT_CAPS: Readonly<Record<keyof MatchLimits, number>> = {
  denseTopK: 500,
  lexicalTopK: 500,
  rerankTopK: 500,
  shortlistSize: 100,
  rrfK: 10_000,
  maxDocuments: 100_000,
};

export function resolveMatchLimits(overrides: Partial<MatchLimits> = {}): MatchLimits {
  const limits: MatchLimits = { ...DEFAULT_MATCH_LIMITS };
  for (const key of Object.keys(DEFAULT_MATCH_LIMITS) as Array<keyof MatchLimits>) {
    const value = overrides[key] ?? limits[key];
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new MatchInputError(`${key} must be a positive safe integer`);
    }
    if (value > LIMIT_CAPS[key]) {
      throw new MatchInputError(`${key} exceeds the supported bound of ${LIMIT_CAPS[key]}`);
    }
    limits[key] = value;
  }
  return limits;
}

/** BM25 lexical retrieval over identifier and prose tokens. */
export function lexicalRank(
  query: string,
  documents: readonly { id: string; text: string }[],
  limit: number,
): string[] {
  if (documents.length === 0 || limit <= 0) return [];
  const queryTerms = [...new Set(tokenize(query))];
  if (queryTerms.length === 0) return [];

  const tokenized = documents.map((document) => tokenize(document.text));
  const lengths = tokenized.map((terms) => terms.length);
  const averageLength = lengths.reduce((sum, length) => sum + length, 0) / documents.length;
  if (averageLength === 0) return [];

  const documentFrequency = new Map<string, number>();
  for (const term of queryTerms) {
    let frequency = 0;
    for (const terms of tokenized) {
      if (terms.includes(term)) frequency += 1;
    }
    documentFrequency.set(term, frequency);
  }

  const scored = documents.map((document, index) => {
    const terms = tokenized[index] ?? [];
    const length = lengths[index] ?? 0;
    const counts = new Map<string, number>();
    for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);

    let score = 0;
    for (const term of queryTerms) {
      const termFrequency = counts.get(term) ?? 0;
      if (termFrequency === 0) continue;
      const frequency = documentFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (documents.length - frequency + 0.5) / (frequency + 0.5));
      const denominator = termFrequency +
        BM25_K1 * (1 - BM25_B + BM25_B * (length / averageLength));
      score += idf * ((termFrequency * (BM25_K1 + 1)) / denominator);
    }
    return { id: document.id, score, index };
  });

  return scored
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, limit)
    .map((entry) => entry.id);
}

export function cosineSimilarity(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length) {
    throw new MatchInputError(`Embedding dimensions differ: ${left.length} and ${right.length}`);
  }
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

export function denseRank(
  query: Float32Array,
  documents: readonly { id: string; vector: Float32Array }[],
  limit: number,
): string[] {
  if (documents.length === 0 || limit <= 0) return [];
  if (query.length === 0) throw new MatchInputError("Query embedding is empty");

  return documents
    .map((document, index) => ({
      id: document.id,
      score: cosineSimilarity(query, document.vector),
      index,
    }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, limit)
    .map((entry) => entry.id);
}

/**
 * Reciprocal rank fusion with 1-based ranks:
 * score(x) = sum(1 / (k + rank(x))) over lists that contain x.
 */
export function reciprocalRankFusion(
  lists: readonly (readonly string[])[],
  k: number = DEFAULT_MATCH_LIMITS.rrfK,
): Map<string, number> {
  if (!Number.isSafeInteger(k) || k <= 0) {
    throw new MatchInputError("rrfK must be a positive safe integer");
  }
  const scores = new Map<string, number>();
  for (const list of lists) {
    const unique = [...new Set(list)];
    unique.forEach((id, index) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1));
    });
  }
  return scores;
}

export async function rankDocuments(
  query: { id?: string | null; text: string },
  documents: readonly MatchDocument[],
  inference?: MatchInferenceDriver,
  options: MatchOptions = {},
): Promise<MatchCandidate[]> {
  const limits = resolveMatchLimits(options.limits);
  if (query.text.trim().length === 0) {
    throw new MatchInputError("Query text must not be empty");
  }
  if (documents.length === 0) return [];
  if (documents.length > limits.maxDocuments) {
    throw new MatchInputError(
      `Candidate corpus has ${documents.length} documents, exceeding maxDocuments=${limits.maxDocuments}`,
    );
  }

  const ids = new Set<string>();
  for (const document of documents) {
    if (document.id.trim().length === 0) throw new MatchInputError("Document id must not be empty");
    if (ids.has(document.id)) throw new MatchInputError(`Duplicate document id: ${document.id}`);
    ids.add(document.id);
  }

  const denseIds = inference
    ? await retrieveDense(query.text, documents, inference, limits.denseTopK, options.instruction)
    : [];
  const lexicalIds = lexicalRank(query.text, documents, limits.lexicalTopK);
  const fused = reciprocalRankFusion([denseIds, lexicalIds], limits.rrfK);
  const denseRanks = new Map(denseIds.map((id, index) => [id, index + 1] as const));
  const lexicalRanks = new Map(lexicalIds.map((id, index) => [id, index + 1] as const));
  const documentsById = new Map(documents.map((document) => [document.id, document] as const));

  let candidates: MatchCandidate[] = [...fused.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([id, rrfScore], index) => {
      const document = documentsById.get(id);
      if (document === undefined) throw new MatchInputError(`Fused unknown document id: ${id}`);
      return {
        id,
        kind: document.kind,
        text: document.text,
        rank: index + 1,
        score: rrfScore,
        rrfScore,
        denseRank: denseRanks.get(id) ?? null,
        lexicalRank: lexicalRanks.get(id) ?? null,
        rerankRank: null,
        rerankScore: null,
        ...(document.digest === undefined ? {} : { digest: document.digest }),
        ...(document.manifest === undefined ? {} : { manifest: document.manifest }),
        ...(document.chunk === undefined ? {} : { chunk: document.chunk }),
      };
    });

  if (options.rerank !== false && inference?.rerank !== undefined && candidates.length > 0) {
    const rerankSet = candidates.slice(0, limits.rerankTopK);
    const rerankOptions: RerankOptions = {};
    if (options.instruction !== undefined) rerankOptions.instruction = options.instruction;
    const ranked = await inference.rerank(
      query.text,
      rerankSet.map((candidate) => ({ id: candidate.id, text: candidate.text })),
      rerankOptions,
    );
    candidates = applyRerank(candidates, rerankSet, ranked);
  }

  return candidates.map((candidate, index) => ({ ...candidate, rank: index + 1 }));
}

async function retrieveDense(
  query: string,
  documents: readonly MatchDocument[],
  inference: MatchInferenceDriver,
  limit: number,
  instruction: string | undefined,
): Promise<string[]> {
  const embedOptions: EmbedOptions = { isQuery: false, instruction };
  const [queryBatch, documentBatch] = await Promise.all([
    inference.embed([query], "dense", { ...embedOptions, isQuery: true }),
    inference.embed(documents.map((document) => document.text), "dense", embedOptions),
  ]);
  const queryVector = queryBatch.vectors[0];
  if (queryVector === undefined) {
    throw new MatchInputError("Inference driver returned no query embedding");
  }
  if (documentBatch.vectors.length !== documents.length) {
    throw new MatchInputError(
      `Inference driver returned ${documentBatch.vectors.length} document embeddings for ${documents.length} documents`,
    );
  }
  return denseRank(queryVector, documents.map((document, index) => ({
    id: document.id,
    vector: documentBatch.vectors[index]!,
  })), limit);
}

function applyRerank(
  all: readonly MatchCandidate[],
  rerankSet: readonly MatchCandidate[],
  ranked: Awaited<ReturnType<NonNullable<MatchInferenceDriver["rerank"]>>>,
): MatchCandidate[] {
  if (ranked.length !== rerankSet.length) {
    throw new MatchInputError(
      `Reranker returned ${ranked.length} results for ${rerankSet.length} candidates`,
    );
  }
  const expected = new Set(rerankSet.map((candidate) => candidate.id));
  const seen = new Set<string>();
  const byId = new Map(rerankSet.map((candidate) => [candidate.id, candidate] as const));
  for (const entry of ranked) {
    if (typeof entry.id !== "string" || entry.id.length === 0) {
      throw new MatchInputError("Reranker result is missing a document id");
    }
    if (!expected.has(entry.id)) {
      throw new MatchInputError(`Reranker returned unknown document id: ${entry.id}`);
    }
    if (seen.has(entry.id)) {
      throw new MatchInputError(`Reranker returned duplicate document id: ${entry.id}`);
    }
    if (!Number.isFinite(entry.score)) {
      throw new MatchInputError(`Reranker returned a non-finite score for ${entry.id}`);
    }
    seen.add(entry.id);
  }

  const ordered = [...ranked].sort((left, right) =>
    left.rank - right.rank ||
    right.score - left.score ||
    (left.id ?? "").localeCompare(right.id ?? "")
  );
  const reranked = ordered.map((entry, index) => {
    const candidate = byId.get(entry.id as string);
    if (candidate === undefined) throw new MatchInputError(`Reranker returned unknown document id: ${entry.id}`);
    return {
      ...candidate,
      rerankRank: index + 1,
      rerankScore: entry.score,
      score: entry.score,
    };
  });
  return [...reranked, ...all.slice(rerankSet.length)];
}
