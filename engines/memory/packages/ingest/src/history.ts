import { digestJson } from "@catizen/protocol";
import { fetchGitHubJson, parseGitHubSource, readSource, record, SourceUnavailableError } from "./source.ts";

function commitSha(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value) ? value : null;
}

export async function resolveSourceHistory(input: Awaited<ReturnType<typeof readSource>>, request: typeof fetch) {
  const { source } = input;
  const repositoryApi = `https://api.github.com/repos/${source.repository}`;
  const gaps: string[] = [];
  const sources = [source];
  async function read(url: string, unavailable: string) {
    try {
      return await fetchGitHubJson(url, request);
    } catch (error) {
      if (!(error instanceof SourceUnavailableError)) throw error;
      gaps.push(unavailable);
      return null;
    }
  }

  let closingCommit: string | null = null;
  let pull = source.kind === "pull_request" ? input : undefined;
  if (source.kind === "issue") {
    const events = await read(`${repositoryApi}/issues/${source.number}/timeline?per_page=100`, "ISSUE_TIMELINE_UNAVAILABLE");
    if (Array.isArray(events) && events.length < 100) {
      const pullLinks = new Set<string>();
      for (const value of events) {
        const event = record(value);
        if (event?.event === "closed") closingCommit = commitSha(event.commit_id);
        if (event?.event === "reopened") closingCommit = null;
        const linked = record(record(event?.source)?.issue);
        if (event?.event !== "cross-referenced" || !record(linked?.pull_request) ||
          typeof linked?.html_url !== "string") continue;
        try {
          const ref = parseGitHubSource(linked.html_url);
          if (ref.kind === "pull_request" && ref.repository.toLowerCase() === source.repository.toLowerCase()) {
            pullLinks.add(ref.sourceUrl.toLowerCase());
          }
        } catch {
          // Timeline data can link to destinations outside the supported source format.
        }
      }
      if (pullLinks.size === 1) {
        try {
          pull = await readSource([...pullLinks][0]!, request);
          sources.push(pull.source);
        } catch (error) {
          if (!(error instanceof SourceUnavailableError)) throw error;
          gaps.push("LINKED_PULL_UNAVAILABLE");
        }
      } else if (pullLinks.size > 1) gaps.push("AMBIGUOUS_PULL_LINKS");
    } else if (events !== null) gaps.push("ISSUE_TIMELINE_INCOMPLETE");
  }

  const mergeHint = pull?.source.mergeCommitHint;
  const conflicting = closingCommit && mergeHint && closingCommit !== mergeHint;
  if (conflicting) gaps.push("CONFLICTING_FIX_REVISIONS");
  const candidate = conflicting ? null : closingCommit ?? mergeHint ?? null;
  const commit = candidate ? record(await read(`${repositoryApi}/commits/${candidate}?per_page=100`, "FIX_COMMIT_UNAVAILABLE")) : undefined;
  const fixed = commit?.sha === candidate && candidate !== null ? candidate : null;
  if (!fixed) gaps.push("FIX_REVISION_UNRESOLVED");

  const parent = Array.isArray(commit?.parents) ? commit.parents : [];
  // A single-parent final commit may be just the last commit of a multi-commit rebase.
  const singleCommit = parent.length === 1 && (closingCommit === fixed && !pull || pull?.mergeCommitCount === 1);
  const previous = fixed && (parent.length === 2 || singleCommit)
    ? commitSha(record(parent[0])?.sha) : null;
  const base = previous === fixed ? null : previous;
  if (!base) gaps.push("BASE_REVISION_UNRESOLVED");

  const files = fixed && Array.isArray(commit?.files) ? commit.files.slice(0, 100).flatMap(value => {
    const file = record(value);
    if (typeof file?.filename !== "string" || !file.filename.isWellFormed()) return [];
    return [{
      sourceUrl: `https://github.com/${source.repository}/commit/${fixed}`,
      revision: fixed,
      file: file.filename,
      blobSha: commitSha(file.sha),
      patchDigest: typeof file.patch === "string" ? digestJson(file.patch.toWellFormed()) : null,
      testPath: /(^|\/)(__tests__|tests?)\/|(?:[.-](?:spec|test))\.[cm]?[jt]sx?$/i.test(file.filename),
    }];
  }) : [];
  if (!files.length) gaps.push("DIFF_UNAVAILABLE");
  if (Array.isArray(commit?.files) && commit.files.length >= 100) gaps.push("DIFF_MAY_BE_TRUNCATED");
  if (!files.some(file => file.testPath)) gaps.push("CHANGED_TEST_UNRESOLVED");

  return {
    sources, files, gaps,
    revisions: { base, fix: fixed, basis: fixed ? closingCommit ? "ISSUE_CLOSING_COMMIT" : "MERGED_PULL" : null },
  };
}
