export type ToolResponse = {
  isError: boolean;
  structuredContent?: object;
  content: Array<{ type: "text"; text: string }>;
};

/**
 * Builds an MCP tool result. The default profile returns the value twice (structuredContent and a JSON text block)
 * so every client can read it. The lean profile keeps only the text block: coding agents read content[0].text,
 * and the duplicate structured copy doubles the tokens a tool response costs.
 */
export function toolResponse(value: object, isError = false, lean = false): ToolResponse {
  const text = JSON.stringify(value);
  return lean
    ? { isError, content: [{ type: "text", text }] }
    : { isError, structuredContent: value, content: [{ type: "text", text }] };
}

/** Drops structuredContent from a handler result that was built by the default helper. Other results pass through. */
export function stripStructuredContent<T>(response: T): T {
  if (!response || typeof response !== "object" || !("structuredContent" in response)) return response;
  const { isError, content } = response as unknown as ToolResponse;
  return { isError: Boolean(isError), content } as unknown as T;
}

/** Candidate fields a coding agent needs to apply a fix; the rest is echo of the query or metadata about the source. */
export function leanSearchCandidate(candidate: {
  id: string; title: string; rootCause?: string; resolution: string; executionPath: string; repoProtection?: string;
}) {
  return {
    id: candidate.id, title: candidate.title,
    ...(candidate.rootCause ? { rootCause: candidate.rootCause } : {}),
    resolution: candidate.resolution, executionPath: candidate.executionPath,
    ...(candidate.repoProtection ? { repoProtection: candidate.repoProtection } : {}),
  };
}
