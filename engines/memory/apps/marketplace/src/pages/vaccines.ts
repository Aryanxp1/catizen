import { badge, escapeHtml, layout, type Page, upstreamPage, currentViewer } from "../html.ts";
import { digestPattern, registryGet, RegistryError } from "../registry-client.ts";

type Vaccine = {
  id: string;
  version: string;
  digest: string;
  title: string;
  failureFamily: string;
  contract: string;
  level: number;
  state: string;
};
type Evidence = { kind: string; digest: string; sourceUri: string | null };
type VaccineDetail = Vaccine & {
  manifest: Record<string, unknown>;
  evidence: Evidence[];
};

export function safeSourceUrl(raw: unknown): string | null {
  try {
    const parsed = new URL(String(raw));
    return ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : null;
  } catch {
    return null;
  }
}

function exploreUrl(params: URLSearchParams, cursor?: string | null): string {
  const next = new URLSearchParams(params);
  if (cursor) next.set("cursor", cursor);
  else next.delete("cursor");
  const query = next.toString();
  return query ? `/explore?${query}` : "/explore";
}

export async function explore(url: URL): Promise<Page> {
  const filters = new URLSearchParams();
  for (const key of ["q", "family", "level", "version", "cursor"]) {
    const value = url.searchParams.get(key)?.trim();
    if (value) filters.set(key, value);
  }
  try {
    const { data } = await registryGet<{ items: Vaccine[]; nextCursor: string | null }>(`/api/v1/vaccines${filters.size ? `?${filters}` : ""}`);
    const items = Array.isArray(data.items) ? data.items : [];
    const body = `<section class="page-heading"><h1>Regression vaccines</h1><p>Browse portable checks for JavaScript and TypeScript behavior.</p></section>
      <section class="filter-panel" aria-labelledby="filter-title"><h2 id="filter-title">Filter vaccines</h2>
      <form action="/explore" method="get" role="search">
        <label class="query-label">Capability or failure family<input name="q" value="${escapeHtml(filters.get("q"))}" placeholder="e.g. queued cancellation" autocomplete="off"></label>
        <label>Failure family<select name="family"><option value="">Any family</option>${[
          ["stale_completion", "Stale completion"], ["queued_cancellation", "Queued cancellation"], ["duplicate_execution", "Duplicate execution"],
        ].map(([value, label]) => `<option value="${value}"${filters.get("family") === value ? " selected" : ""}>${label}</option>`).join("")}</select></label>
        <label>Minimum evidence<select name="level"><option value="">All published</option>${[
          ["2", "L2 · Source validated"], ["3", "L3 · Transferred"], ["4", "L4 · Generalized"],
        ].map(([value, label]) => `<option value="${value}"${filters.get("level") === value ? " selected" : ""}>${label}</option>`).join("")}</select></label>
        <label>Version<input name="version" value="${escapeHtml(filters.get("version"))}" placeholder="e.g. 1.2.0"></label>
        <button class="button" type="submit">Apply filters</button>
      </form></section>
      <section class="results" aria-labelledby="results-title"><div class="section-head"><h2 id="results-title">Vaccines</h2>${filters.size ? `<a class="quiet-link" href="/explore">Clear filters</a>` : ""}</div>
      ${items.length ? `<div class="vaccine-list">${items.map((item) => `<article class="vaccine-card"><div class="card-top"><span class="family">${escapeHtml(String(item.failureFamily ?? "").replaceAll("_", " "))}</span>${badge(item.state)}</div><h3><a href="/vaccines/${encodeURIComponent(item.digest)}">${escapeHtml(item.title)}</a></h3><p class="contract">${escapeHtml(item.contract)}</p><dl class="meta-grid"><div><dt>Version</dt><dd>${escapeHtml(item.version)}</dd></div><div><dt>Qualification</dt><dd>${escapeHtml(item.level)}</dd></div><div><dt>Vaccine ID</dt><dd class="mono">${escapeHtml(item.id)}</dd></div></dl></article>`).join("")}</div>${data.nextCursor ? `<nav class="pagination" aria-label="Vaccine results pages"><a class="button secondary" href="${escapeHtml(exploreUrl(filters, data.nextCursor))}">Next page <span aria-hidden="true">→</span></a></nav>` : ""}` : `<div class="empty-state"><h3>No vaccines found</h3><p>Try a broader capability, family, level, or version filter.</p><p><a class="button" href="/fixes">Browse open-source fix library</a> ${currentViewer() ? `<a class="button secondary" href="/account#quickstart">Connect your agent</a>` : `<a class="button secondary" href="/signup">Create a workspace</a>`}</p></div>`}</section>`;
    return { status: 200, html: layout("Explore vaccines", body, "explore") };
  } catch (error) {
    if (error instanceof RegistryError && error.status === 422) {
      return { status: 422, html: layout("Invalid filter", '<section class="notice"><h1>Invalid filter</h1><a class="button" href="/explore">Clear filters</a></section>', "explore") };
    }
    return upstreamPage(error, "Vaccines", "explore");
  }
}

function listSection(title: string, values: unknown): string {
  const list = Array.isArray(values) ? values : [];
  return list.length ? `<section class="detail-panel"><h2>${escapeHtml(title)}</h2><ul class="plain-list">${list.map((value) => `<li>${escapeHtml(value)}</li>`).join("")}</ul></section>` : "";
}

export async function vaccineDetail(digest: string | null): Promise<Page> {
  if (digest === null || !digestPattern.test(digest)) {
    return { status: 400, html: layout("Invalid digest", `<section class="notice error" role="alert"><h1>Invalid vaccine digest</h1><p>The vaccine digest is malformed.</p><a class="button" href="/explore">Explore vaccines</a></section>`, "explore") };
  }
  try {
    const { data, status } = await registryGet<VaccineDetail>(`/api/v1/versions/${encodeURIComponent(digest)}`);
    const family = String(data.failureFamily ?? "").replaceAll("_", " ");
    const state = status === 410 ? "revoked" : data.state;
    const manifest = data.manifest && typeof data.manifest === "object" ? data.manifest : {};
    const provenance = manifest.provenance && typeof manifest.provenance === "object" ? manifest.provenance as Record<string, unknown> : {};
    const oracle = manifest.oracle && typeof manifest.oracle === "object" ? JSON.stringify(manifest.oracle, null, 2) : "No oracle supplied.";
    const sourceUrl = safeSourceUrl(provenance.source_url);
    const evidence = Array.isArray(data.evidence) ? data.evidence : [];
    const controls = Array.isArray(manifest.controls) ? manifest.controls.map((control) => control?.id) : [];
    const body = `<p class="breadcrumb"><a href="/explore">Explore</a><span aria-hidden="true">/</span><span>Vaccine detail</span></p>
      ${status === 410 ? `<div class="revoked-banner" role="alert"><strong>Revoked version</strong><span>This digest has been revoked and must not be used.</span></div>` : ""}
      <section class="detail-heading"><div><p class="eyebrow">${escapeHtml(family)} / ${escapeHtml(data.id)}</p><h1>${escapeHtml(data.title)}</h1><p class="lead">${escapeHtml(data.contract)}</p></div><div class="heading-status">${badge(state)}</div></section>
      <div class="detail-grid"><div class="detail-main">
        <section class="detail-panel"><h2>Version</h2><dl class="meta-grid">
          <div><dt>Release</dt><dd>${escapeHtml(data.version)}</dd></div>
          <div><dt>Qualification</dt><dd>L${escapeHtml(data.level)}</dd></div>
          <div><dt>Failure family</dt><dd>${escapeHtml(family)}</dd></div>
        </dl></section>
        ${listSection("Prerequisites", manifest.prerequisites)}
        ${listSection("Exclusions", manifest.exclusions)}
        <section class="detail-panel"><h2>Oracle</h2><pre>${escapeHtml(oracle)}</pre></section>
        ${listSection("Controls", controls)}
        <section class="detail-panel"><p class="eyebrow">LINEAGE</p><h2>Source and revision</h2><dl class="meta-grid"><div><dt>Source revision</dt><dd class="mono break-word">${escapeHtml(provenance.buggy_sha || "Not supplied")}</dd></div><div><dt>Attribution</dt><dd>${escapeHtml(provenance.attribution || "Not supplied")}</dd></div><div><dt>License</dt><dd>${escapeHtml(provenance.license || "Not supplied")}</dd></div></dl>${sourceUrl ? `<a class="quiet-link source-link" href="${escapeHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer">Open source reference <span aria-hidden="true">↗</span></a>` : `<p class="muted">No safe HTTP or HTTPS source link was supplied.</p>`}${provenance.fixed_sha ? `<p class="revision"><span class="muted">Fixed revision</span><code>${escapeHtml(provenance.fixed_sha)}</code></p>` : ""}${data.manifest && typeof data.manifest.parent_digest === "string" ? `<p class="revision"><span class="muted">Parent digest</span><code>${escapeHtml(data.manifest.parent_digest)}</code></p>` : ""}</section>
      </div><aside class="detail-side"><section class="detail-panel"><p class="eyebrow">EVIDENCE</p><h2>Qualification records</h2>${evidence.length ? `<ul class="evidence-list">${evidence.map((item) => { const uri = safeSourceUrl(item.sourceUri); return `<li><span class="evidence-kind">${escapeHtml(item.kind)}</span><code>${escapeHtml(item.digest)}</code>${uri ? `<a href="${escapeHtml(uri)}" target="_blank" rel="noopener noreferrer">View source <span aria-hidden="true">↗</span></a>` : `<span class="muted">Source unavailable</span>`}</li>`; }).join("")}</ul>` : `<p class="muted">No evidence records supplied for this version.</p>`}</section><section class="detail-panel digest-panel"><p class="eyebrow">PINNED VERSION</p><code>${escapeHtml(data.digest)}</code><p class="muted">Review scope, prerequisites, and source evidence before use.</p><p class="muted"><a href="/publish?digest=${encodeURIComponent(digest)}">Check lifecycle in Publish</a></p></section></aside></div>`;
    return { status, html: layout(`${data.title} · ${data.version}`, body, "explore") };
  } catch (error) {
    if (error instanceof RegistryError && error.status === 404) {
      return { status: 404, html: layout("Vaccine unavailable", '<section class="notice"><h1>Vaccine unavailable</h1><p>No published version matches this digest.</p><a class="button" href="/explore">Explore vaccines</a></section>', "explore") };
    }
    return upstreamPage(error, "Vaccine", "explore");
  }
}
