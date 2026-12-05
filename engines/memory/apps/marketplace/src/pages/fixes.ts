import { currentViewer, escapeHtml, layout, type Page, upstreamPage } from "../html.ts";
import { RegistryError, registryGet } from "../registry-client.ts";
import { safeSourceUrl } from "./vaccines.ts";

type FixItem = {
  eventId: string; id: string; createdAt: string; stack: string; difficulty: "common-ai-trap" | "niche";
  repo: string; license: string; prNumber: number; sourceUrl: string; tags: string[];
  fix: { title: string; symptom: string; context: string; rootCause?: string; resolution: string; verification: { check: string; outcome: "passed" } };
};
type FixListing = { total: number; filtered: number; stacks: string[]; difficulties: string[]; licenses: string[]; items: FixItem[] };

function queryFor(url: URL): URLSearchParams {
  const query = new URLSearchParams();
  for (const key of ["q", "stack", "difficulty", "license"]) {
    const value = url.searchParams.get(key)?.trim();
    if (value) query.set(key, value);
  }
  return query;
}

const FIXES_PER_PAGE = 50;

function parsePage(raw: string | null): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

function pageHref(filters: URLSearchParams, page: number): string {
  const next = new URLSearchParams(filters);
  if (page > 1) next.set("page", String(page));
  else next.delete("page");
  return next.size ? `/fixes?${next}` : "/fixes";
}

export async function fixesPage(url: URL): Promise<Page> {
  const filters = queryFor(url);
  try {
    const { data } = await registryGet<FixListing>(`/api/v1/community/fixes${filters.size ? `?${filters}` : ""}`);
    const allItems = Array.isArray(data.items) ? data.items : [];
    const totalFiltered = data.filtered ?? allItems.length;
    const totalPages = Math.max(1, Math.ceil(allItems.length / FIXES_PER_PAGE));
    const currentPage = Math.min(parsePage(url.searchParams.get("page")), totalPages);
    const start = (currentPage - 1) * FIXES_PER_PAGE;
    const items = allItems.slice(start, start + FIXES_PER_PAGE);
    const stacks = Array.isArray(data.stacks) ? data.stacks : [];
    const difficulties = Array.isArray(data.difficulties) ? data.difficulties : [];
    const licenses = Array.isArray(data.licenses) ? data.licenses : [];
    const cards = items.map((item) => {
      const difficulty = item.difficulty === "common-ai-trap" ? "AI trap" : "Niche";
      const difficultyClass = item.difficulty === "common-ai-trap" ? "difficulty-trap" : "difficulty-niche";
      const prUrl = safeSourceUrl(item.sourceUrl);
      return `<article class="fix-card"><div class="fix-card-head"><div><p class="eyebrow">${escapeHtml(item.repo)}</p><h2>${escapeHtml(item.fix.title)}</h2></div><div class="fix-meta"><span class="status verified">${escapeHtml(item.license)}</span><span class="status neutral">${escapeHtml(item.stack)}</span><span class="status ${difficultyClass}">${difficulty}</span></div></div>
        <div class="fix-tags">${item.tags.map((tag) => `<span>${escapeHtml(tag)}</span>`).join("")}</div>
        <dl class="fix-dl"><div><dt>Symptom</dt><dd>${escapeHtml(item.fix.symptom)}</dd></div><div><dt>Context</dt><dd>${escapeHtml(item.fix.context)}</dd></div>${item.fix.rootCause ? `<div><dt>Root cause</dt><dd>${escapeHtml(item.fix.rootCause)}</dd></div>` : ""}<div><dt>Resolution</dt><dd>${escapeHtml(item.fix.resolution)}</dd></div><div><dt>Verification</dt><dd><span class="status verified">Passed</span> ${escapeHtml(item.fix.verification.check)}</dd></div></dl>
        ${prUrl ? `<a class="quiet-link source-link" href="${escapeHtml(prUrl)}" target="_blank" rel="noopener noreferrer">View PR #${escapeHtml(item.prNumber)} on GitHub <span aria-hidden="true">↗</span></a>` : (item.repo === "community" ? `<p class="muted">Shared anonymously by the Catizen community</p>` : `<p class="muted">No safe HTTP or HTTPS pull request link was supplied.</p>`)}
      </article>`;
    }).join("");
    const rangeLabel = totalPages > 1 ? ` · Showing ${start + 1}–${start + items.length} (Page ${currentPage} of ${totalPages})` : "";
    const pager = totalPages > 1 ? `<nav class="pager" aria-label="Fix library pagination">${currentPage > 1 ? `<a class="button" href="${escapeHtml(pageHref(filters, currentPage - 1))}">← Previous</a>` : ""}<span class="muted">Page ${currentPage} of ${totalPages}</span>${currentPage < totalPages ? `<a class="button" href="${escapeHtml(pageHref(filters, currentPage + 1))}">Next →</a>` : ""}</nav>` : "";
    const body = `<section class="page-heading fix-heading"><p class="eyebrow">OPEN SOURCE · VERIFIED REPAIRS</p><h1>Community fix library</h1><p class="lead">Practical fixes drawn from real, permissively licensed open-source pull requests.</p><div class="identity-row"><span class="status verified">${escapeHtml(data.total ?? 0)} verified fixes</span><span class="status neutral">${licenses.length} licenses</span>${currentViewer() ? `<a class="button" href="/account#quickstart">Connect your agent</a>` : `<a class="button" href="/signup">Sign up &amp; connect MCP</a>`}</div></section>
      <section class="filter-panel" aria-labelledby="fix-filter-title"><h2 id="fix-filter-title">Find a fix</h2><form action="/fixes" method="get" role="search">
        <label class="query-label">Search symptoms, causes, repositories, or tags<input name="q" value="${escapeHtml(filters.get("q"))}" placeholder="e.g. stale async completion" autocomplete="off"></label>
        <label>Stack<select name="stack"><option value="">Any stack</option>${stacks.map((value) => `<option value="${escapeHtml(value)}"${filters.get("stack") === value ? " selected" : ""}>${escapeHtml(value)}</option>`).join("")}</select></label>
        <label>Difficulty<select name="difficulty"><option value="">Any difficulty</option>${difficulties.map((value) => `<option value="${escapeHtml(value)}"${filters.get("difficulty") === value ? " selected" : ""}>${value === "common-ai-trap" ? "AI trap" : "Niche"}</option>`).join("")}</select></label>
        <label>License<select name="license"><option value="">Any license</option>${licenses.map((value) => `<option value="${escapeHtml(value)}"${filters.get("license") === value ? " selected" : ""}>${escapeHtml(value)}</option>`).join("")}</select></label>
        <button class="button" type="submit">Apply filters</button>
      </form></section>
      <section class="results" aria-labelledby="community-fixes-title"><div class="section-head"><h2 id="community-fixes-title">${escapeHtml(totalFiltered)} fixes${escapeHtml(rangeLabel)}</h2>${filters.size ? `<a class="quiet-link" href="/fixes">Clear filters</a>` : ""}</div>${cards || `<div class="empty-state"><h3>No fixes found</h3><p>Try broader search terms or clear the filters.</p></div>`}${pager}</section>`;
    return { status: 200, html: layout("Community fix library", body, "fixes") };
  } catch (error) {
    if (error instanceof RegistryError && error.status === 422) return { status: 422, html: layout("Invalid filter", '<section class="notice"><h1>Invalid filter</h1><a class="button" href="/fixes">Clear filters</a></section>', "fixes") };
    return upstreamPage(error, "Community fix library", "fixes");
  }
}
