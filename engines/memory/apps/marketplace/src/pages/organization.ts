import { badge, escapeHtml, layout, notFound, notice, type Page, tokenRequired, upstreamPage } from "../html.ts";
import { digestPattern, hasApiToken, isUuid, registryGet, RegistryError } from "../registry-client.ts";

// Organization views read through the server-side read token. Every page here returns no-store and
// checks the token before calling the registry, so an unset token never produces an upstream request.

type Repository = { id: string; repoRef: string };
type Snapshot = { id: string; commitSha: string; lockDigest: string; indexStatus: string };
type RepositoryDetail = Repository & {
  latestSnapshot: Snapshot | null;
  subscriptions: { digest: string; enforced: boolean; state?: string }[];
  findings?: { id: string; oracleId: string; runId: string; targetSha: string }[];
};
type Job = { id: string; kind: string; state: string; createdAt: string };
type JobDetail = Job & { input?: unknown; result?: unknown; attempt: number; maxAttempts: number };
type JobEvent = { state?: string; action?: string; createdAt: string };
type Run = { id: string; jobId?: string; manifestDigest: string; outcome: string; bundleDigest: string };
type Patch = {
  findingId: string;
  diffDigest: string;
  verificationState: string;
  oracleId: string;
  targetSha: string;
  approved: boolean;
  diff?: unknown;
  verification?: { frozen?: unknown; targetChecks?: unknown } | null;
};

const SENSITIVE_KEY = /token|secret|password|passwd|authorization|credential|cookie|api[-_]?key|private/i;
const BEARER = /Bearer\s+\S+/gi;
const MAX_DIFF_CHARS = 200_000;

/** Defense in depth: job results are stored as the worker wrote them, so mask credential-like keys and bearer strings. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 20) return "[truncated]";
  if (typeof value === "string") return value.replace(BEARER, "Bearer [redacted]");
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, SENSITIVE_KEY.test(key) ? "[redacted]" : redact(item, depth + 1)]));
  }
  return value;
}

export function renderDiff(diff: string): string {
  const truncated = diff.length > MAX_DIFF_CHARS;
  const text = truncated ? diff.slice(0, MAX_DIFF_CHARS) : diff;
  const before: string[] = [];
  const after: string[] = [];
  for (const line of text.split("\n")) {
    const kind = line.startsWith("+++") || line.startsWith("---") ? "diff-file"
      : line.startsWith("@@") ? "diff-hunk"
        : line.startsWith("+") ? "diff-add"
          : line.startsWith("-") ? "diff-del" : "diff-context";
    const content = `<span class="diff-line ${kind}">${escapeHtml(line)}</span>`;
    const spacer = '<span class="diff-line" aria-hidden="true"></span>';
    before.push(kind === "diff-add" ? spacer : content);
    after.push(kind === "diff-del" ? spacer : content);
  }
  return `<div class="diff-columns">
    <section><h3>Before</h3><pre class="diff" tabindex="0" aria-label="Patch before">${before.join("")}</pre></section>
    <section><h3>After</h3><pre class="diff" tabindex="0" aria-label="Patch after">${after.join("")}</pre></section>
  </div>${truncated ? `<p class="muted">Diff truncated at ${MAX_DIFF_CHARS} characters.</p>` : ""}`;
}

const tokenMissing = (subject: string): Page => tokenRequired(subject);

export async function repositoriesPage(): Promise<Page> {
  if (!hasApiToken()) return tokenMissing("Repositories");
  try {
    const { data } = await registryGet<{ items: Repository[] }>("/api/v1/repositories", { authenticated: true });
    const items = Array.isArray(data.items) ? data.items : [];
    const list = items.length
      ? `<div class="table-wrap"><table class="data-table"><caption class="sr-only">Repositories in this organization</caption><thead><tr><th scope="col">Repository</th><th scope="col">Identifier</th></tr></thead><tbody>${items.map((item) => `<tr><th scope="row"><a href="/repositories/${encodeURIComponent(item.id)}">${escapeHtml(item.repoRef)}</a></th><td class="mono break-word">${escapeHtml(item.id)}</td></tr>`).join("")}</tbody></table></div>`
      : `<div class="empty-state"><h3>No repositories yet</h3><p>Repositories appear here after they are registered with this organization.</p></div>`;
    return {
      status: 200,
      html: layout("Repositories", `<section class="page-heading"><p class="eyebrow">ORGANIZATION</p><h1>Repositories</h1><p>Repositories registered to this organization, with their latest indexed snapshot and vaccine subscriptions.</p></section>${list}`, "repositories"),
    };
  } catch (error) {
    return upstreamPage(error, "Repositories", "repositories");
  }
}

export async function repositoryPage(id: string): Promise<Page> {
  if (!hasApiToken()) return tokenMissing("Repository");
  if (!isUuid(id)) return notFound("Repository");
  try {
    const { data: repo } = await registryGet<RepositoryDetail>(`/api/v1/repositories/${encodeURIComponent(id)}`, { authenticated: true });
    const snapshot = repo.latestSnapshot;
    const subscriptions = Array.isArray(repo.subscriptions) ? repo.subscriptions : [];
    const snapshotHtml = snapshot
      ? `<dl class="meta-grid"><div><dt>Commit</dt><dd class="mono break-word">${escapeHtml(snapshot.commitSha)}</dd></div><div><dt>Index status</dt><dd>${badge(snapshot.indexStatus)}</dd></div><div><dt>Lock digest</dt><dd class="mono break-word">${escapeHtml(snapshot.lockDigest)}</dd></div></dl>`
      : `<p class="muted">No snapshot has been indexed for this repository yet.</p>`;
    const subscriptionHtml = subscriptions.length
      ? `<ul class="subscription-list">${subscriptions.map((sub) => {
        const link = digestPattern.test(sub.digest) ? `<a href="/vaccines/${encodeURIComponent(sub.digest)}">Open vaccine version</a>` : `<span class="muted">Digest unavailable</span>`;
        return `<li><code>${escapeHtml(sub.digest)}</code><span class="subscription-meta">${sub.enforced ? badge("enforced", "Enforced") : badge("not_enforced", "Not enforced")} ${sub.state ? badge(sub.state) : ""} ${link}</span></li>`;
      }).join("")}</ul>`
      : `<p class="muted">No vaccines are subscribed to this repository.</p>`;
    const findings = (repo.findings ?? []).filter((finding) => isUuid(finding.id) && isUuid(finding.runId));
    const findingsHtml = findings.length
      ? `<ul class="subscription-list">${findings.map((finding) =>
        `<li><strong>${escapeHtml(finding.oracleId)}</strong><code>${escapeHtml(finding.targetSha)}</code>
          <span class="subscription-meta"><a href="/runs/${finding.runId}">View run</a><a href="/patches/${finding.id}">Review repair</a></span></li>`
      ).join("")}</ul>`
      : `<p class="muted">No findings recorded for this repository.</p>`;
    const body = `<p class="breadcrumb"><a href="/repositories">Repositories</a><span aria-hidden="true">/</span><span>${escapeHtml(repo.repoRef)}</span></p>
      <section class="detail-heading"><div><p class="eyebrow">REPOSITORY / ${escapeHtml(repo.id)}</p><h1 class="break-word">${escapeHtml(repo.repoRef)}</h1></div></section>
      <div class="detail-grid"><div class="detail-main">
        <section class="detail-panel"><h2>Latest snapshot</h2>${snapshotHtml}</section>
        <section class="detail-panel"><h2>Findings</h2>${findingsHtml}</section>
      </div><aside class="detail-side"><section class="detail-panel"><h2>Vaccine subscriptions</h2>${subscriptionHtml}</section></aside></div>`;
    return { status: 200, html: layout(repo.repoRef, body, "repositories") };
  } catch (error) {
    return upstreamPage(error, "Repository", "repositories");
  }
}

export async function jobsPage(url: URL): Promise<Page> {
  const cursor = url.searchParams.get("cursor")?.trim() || null;
  if (cursor !== null && !isUuid(cursor)) {
    return {
      status: 422,
      html: layout("Invalid cursor", notice("Invalid job cursor", `<p>Job cursors come from the Next page link.</p><a class="button" href="/jobs">Return to the first page</a>`, "error"), "jobs"),
    };
  }
  if (!hasApiToken()) return tokenMissing("Run console");
  try {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    const { data } = await registryGet<{ items: Job[]; nextCursor: string | null }>(`/api/v1/jobs${query}`, { authenticated: true });
    const items = Array.isArray(data.items) ? data.items : [];
    const next = isUuid(data.nextCursor) ? data.nextCursor : null;
    const table = items.length
      ? `<div class="table-wrap"><table class="data-table"><caption class="sr-only">Organization jobs in identifier order</caption><thead><tr><th scope="col">Job</th><th scope="col">Kind</th><th scope="col">State</th><th scope="col">Created</th></tr></thead><tbody>${items.map((job) => `<tr><th scope="row"><a href="/jobs/${encodeURIComponent(job.id)}" class="mono">${escapeHtml(job.id)}</a></th><td>${escapeHtml(job.kind)}</td><td>${badge(job.state)}</td><td><time datetime="${escapeHtml(job.createdAt)}">${escapeHtml(job.createdAt)}</time></td></tr>`).join("")}</tbody></table></div>`
      : `<div class="empty-state"><h3>No jobs on this page</h3><p>${cursor ? "This page is empty. Return to the first page." : "Jobs created for this organization appear here."}</p></div>`;
    const pager = `<nav class="pagination pager" aria-label="Job pages">${cursor ? `<a class="button secondary" href="/jobs">First page</a>` : ""}${next ? `<a class="button secondary" href="/jobs?cursor=${encodeURIComponent(next)}">Next page <span aria-hidden="true">→</span></a>` : ""}</nav>`;
    const body = `<section class="page-heading"><p class="eyebrow">ORGANIZATION</p><h1>Run console</h1><p>Background jobs for this organization. Jobs are listed in identifier order, and each page continues from the last identifier.</p></section>${table}${cursor || next ? pager : ""}`;
    return { status: 200, html: layout("Run console", body, "jobs") };
  } catch (error) {
    return upstreamPage(error, "Jobs", "jobs");
  }
}

function eventFailure(error: unknown): string {
  const status = error instanceof RegistryError ? error.status : 0;
  if (status === 404) return "No events are recorded for this job.";
  if (status === 401 || status === 403) return "The marketplace token cannot read job events.";
  return "Events are temporarily unavailable from the registry.";
}

export async function jobPage(id: string): Promise<Page> {
  if (!hasApiToken()) return tokenMissing("Job");
  if (!isUuid(id)) return notFound("Job");
  const path = encodeURIComponent(id);
  const [jobOutcome, eventOutcome] = await Promise.allSettled([
    registryGet<JobDetail>(`/api/v1/jobs/${path}`, { authenticated: true }),
    registryGet<{ events: JobEvent[] }>(`/api/v1/jobs/${path}/events`, { authenticated: true }),
  ]);
  if (jobOutcome.status === "rejected") return upstreamPage(jobOutcome.reason, "Job", "jobs");
  const job = jobOutcome.value.data;
  const events = eventOutcome.status === "fulfilled" && Array.isArray(eventOutcome.value.data.events) ? eventOutcome.value.data.events : null;
  const timelineHtml = eventOutcome.status === "rejected"
    ? `<p class="notice-inline error" role="status">${escapeHtml(eventFailure(eventOutcome.reason))}</p>`
    : events && events.length
      ? `<ol class="timeline">${events.map((event) => `<li><div>${event.state ? badge(event.state) : `<span class="event-action">${escapeHtml(event.action ?? "event")}</span>`}</div><time class="muted" datetime="${escapeHtml(event.createdAt)}">${escapeHtml(event.createdAt)}</time></li>`).join("")}</ol>`
      : `<p class="muted">No events recorded.</p>`;
  const resultHtml = job.result === undefined || job.result === null
    ? `<p class="muted">No result recorded.</p>`
    : `<pre class="result-block" tabindex="0" aria-label="Redacted job result">${escapeHtml(JSON.stringify(redact(job.result), null, 2))}</pre>`;
  const body = `<p class="breadcrumb"><a href="/jobs">Run console</a><span aria-hidden="true">/</span><span class="mono">${escapeHtml(job.id)}</span></p>
    <section class="detail-heading"><div><p class="eyebrow">JOB / ${escapeHtml(job.kind)}</p><h1>Job ${escapeHtml(job.id)}</h1></div><div class="heading-status">${badge(job.state)}</div></section>
    <div class="detail-grid"><div class="detail-main">
      <section class="detail-panel"><h2>Result</h2><p class="muted">Credential-like fields are masked before display.</p>${resultHtml}</section>
    </div><aside class="detail-side">
      <section class="detail-panel"><h2>Attempts</h2><dl class="meta-grid"><div><dt>Attempt</dt><dd>${escapeHtml(job.attempt)} of ${escapeHtml(job.maxAttempts)}</dd></div><div><dt>Created</dt><dd><time datetime="${escapeHtml(job.createdAt)}">${escapeHtml(job.createdAt)}</time></dd></div></dl></section>
      <section class="detail-panel"><h2>Events</h2>${timelineHtml}</section>
    </aside></div>`;
  return { status: 200, html: layout(`Job ${job.id}`, body, "jobs") };
}

export async function runPage(id: string): Promise<Page> {
  if (!hasApiToken()) return tokenMissing("Run");
  if (!isUuid(id)) return notFound("Run");
  try {
    const { data: run } = await registryGet<Run>(`/api/v1/runs/${encodeURIComponent(id)}`, { authenticated: true });
    const outcome = String(run.outcome ?? "");
    const manifestLink = digestPattern.test(run.manifestDigest)
      ? `<a href="/vaccines/${encodeURIComponent(run.manifestDigest)}" class="mono break-word">${escapeHtml(run.manifestDigest)}</a>`
      : `<span class="muted">Not available</span>`;
    const body = `<p class="breadcrumb"><a href="/jobs">Run console</a><span aria-hidden="true">/</span><span>Run</span></p>
      <section class="detail-heading"><div><p class="eyebrow">RUN</p><h1>Run outcome</h1><p class="mono break-word muted">${escapeHtml(run.id)}</p></div><div class="heading-status">${badge(outcome, outcome.replaceAll("_", " ").toLowerCase())}</div></section>
      <div class="detail-grid"><div class="detail-main">
        <section class="detail-panel"><h2>Recorded evidence</h2><dl class="meta-grid"><div><dt>Vaccine version</dt><dd>${manifestLink}</dd></div><div><dt>Bundle digest</dt><dd class="mono break-word">${escapeHtml(run.bundleDigest)}</dd></div></dl></section>
      </div>${isUuid(run.jobId) ? `<aside class="detail-side"><section class="detail-panel"><h2>Job</h2><a href="/jobs/${run.jobId}">View result and events</a></section></aside>` : ""}</div>`;
    return { status: 200, html: layout("Run outcome", body, "jobs") };
  } catch (error) {
    return upstreamPage(error, "Run", "jobs");
  }
}

export function patchLookupPage(url: URL): Page {
  const raw = url.searchParams.get("id")?.trim() ?? "";
  const digest = url.searchParams.get("digest")?.trim() ?? "";
  const invalidId = raw !== "" && !isUuid(raw);
  const invalidDigest = digest !== "" && !digestPattern.test(digest);
  if (isUuid(raw) && !invalidDigest) {
    const query = digest ? `?digest=${encodeURIComponent(digest)}` : "";
    return { status: 302, html: "", location: `/patches/${encodeURIComponent(raw)}${query}` };
  }
  const body = `<section class="page-heading"><h1>Open a patch</h1><p>Enter the finding ID to review its patch. If the finding has multiple patches, include the exact patch digest.</p></section>
    ${invalidId ? notice("Invalid finding ID", `<p>Finding IDs are UUIDs.</p>`, "error") : ""}
    ${invalidDigest ? notice("Invalid patch digest", `<p>Enter a SHA-256 digest with the <code>sha256:</code> prefix.</p>`, "error") : ""}
    <form class="lookup-form patch-lookup" action="/patches" method="get" role="search">
      <label>Finding ID<input name="id" value="${escapeHtml(raw)}" required autocomplete="off" spellcheck="false"></label>
      <label>Patch digest (optional)<input name="digest" value="${escapeHtml(digest)}" pattern="sha256:[a-f0-9]{64}" autocomplete="off" spellcheck="false"></label>
      <button class="button" type="submit">Open patch</button>
    </form>`;
  return { status: invalidId || invalidDigest ? 422 : 200, html: layout("Repair review", body, "patches") };
}

export async function patchPage(id: string, digest: string | null): Promise<Page> {
  if (!hasApiToken()) return tokenMissing("Patch");
  if (!isUuid(id)) return notFound("Patch");
  try {
    const query = digest === null ? "" : `?digest=${encodeURIComponent(digest)}`;
    const { data: patch } = await registryGet<Patch>(`/api/v1/patches/${encodeURIComponent(id)}${query}`, { authenticated: true });
    const diffHtml = typeof patch.diff === "string"
      ? renderDiff(patch.diff)
      : `<p class="muted">The registry returns the patch digest but not the diff text for this patch, so the diff body is not shown here. Compare the digest with the patch artifact before approving.</p>`;
    const approvalHtml = patch.approved
      ? badge("approved", "Repair approval recorded")
      : badge("pending", "No repair approval recorded");
    const verification = [
      ["Frozen evidence hashes", patch.verification?.frozen],
      ["Target checks", patch.verification?.targetChecks],
    ].filter(([, value]) => value != null).map(([label, value]) =>
      `<section class="detail-panel"><h2>${escapeHtml(label)}</h2><pre class="result-block" tabindex="0" aria-label="${escapeHtml(label)}">${escapeHtml(JSON.stringify(redact(value), null, 2))}</pre></section>`).join("");
    const body = `<p class="breadcrumb"><a href="/patches">Repair review</a><span aria-hidden="true">/</span><span class="mono">${escapeHtml(patch.findingId)}</span></p>
      <section class="detail-heading"><div><p class="eyebrow">FINDING / ${escapeHtml(patch.oracleId)}</p><h1>Proposed repair</h1></div><div class="heading-status">${approvalHtml}</div></section>
      <div class="detail-grid"><div class="detail-main">
        <section class="detail-panel"><h2>Diff</h2>${diffHtml}</section>${verification}
      </div><aside class="detail-side">
        <section class="detail-panel"><p class="eyebrow">PATCH</p><h2>Digest</h2><code class="digest-code">${escapeHtml(patch.diffDigest)}</code>
          <dl class="meta-grid"><div><dt>Verification</dt><dd>${badge(patch.verificationState)}</dd></div><div><dt>Target SHA</dt><dd class="mono break-word">${escapeHtml(patch.targetSha)}</dd></div></dl></section>
        <section class="detail-panel"><h2>Approval</h2>
          <p class="muted">This page is read-only and does not approve patches.</p>
          <p>Approvals go through <code>POST /api/v1/approvals</code> with a reviewer token that has the <code>registry:approve</code> scope. The approval names the repair action, this digest as its target, and an expiry within seven days.</p>
        </section>
      </aside></div>`;
    return { status: 200, html: layout("Proposed repair", body, "patches") };
  } catch (error) {
    if (error instanceof RegistryError && error.status === 409) {
      const body = notice("Several patches match this finding", '<p>Enter the exact patch digest to choose a repair.</p><a href="/patches">Open patch lookup</a>', "warning");
      return { status: 409, html: layout("Choose a patch", body, "patches") };
    }
    return upstreamPage(error, "Patch", "patches");
  }
}
