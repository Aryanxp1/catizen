import { currentViewer, escapeHtml, layout } from "../html.ts";
import { registryGet } from "../registry-client.ts";

type LibraryStats = { fixes: number; repos: number };
const STATS_TTL_MS = 5 * 60_000;
let statsCache: { stats: LibraryStats; expires: number } | undefined;

/** Live counts from the public community library, cached for a few minutes. Falls back to the last good value. */
async function libraryStats(): Promise<LibraryStats | undefined> {
  const now = Date.now();
  if (statsCache && statsCache.expires > now) return statsCache.stats;
  try {
    const { data } = await registryGet<{ total?: number; items?: { repo?: string }[] }>("/api/v1/community/fixes");
    const items = data.items ?? [];
    const repos = new Set(items.map((item) => item.repo).filter((repo) => repo && repo !== "community")).size;
    const stats = { fixes: data.total ?? items.length, repos };
    statsCache = { stats, expires: now + STATS_TTL_MS };
    return stats;
  } catch {
    return statsCache?.stats;
  }
}

const commands = `npm install -g catizen\ncatizen auth login\ncatizen init --mcp --hooks`;

export async function homePage(): Promise<{ status: number; html: string }> {
  const stats = await libraryStats();
  const viewer = currentViewer();
  const fixes = stats ? escapeHtml(stats.fixes) : "";
  const repos = stats ? escapeHtml(stats.repos) : "";
  const body = `<div class="marketing">
    <section class="hero" aria-labelledby="hero-title"><div class="hero-copy"><p class="eyebrow">SHARED, VERIFIED BUG-FIX MEMORY</p><h1 id="hero-title">Fix it once. Give every agent the answer.</h1>
      <p class="lead">Catizen gives coding agents a shared memory of verified fixes. Search what your team and the community have already solved, then save the next fix for the agent that comes after.</p>
      <div class="button-row"><a class="button" href="#install">Install Catizen</a><a class="button secondary" href="/fixes">${stats ? `Browse ${fixes} community fixes` : "Browse community fixes"}</a></div>
      <p class="hero-note">Works with Claude Code, Codex, and Cursor</p></div>
      <div><figure class="terminal" id="install"><figcaption>QUICKSTART · 3 COMMANDS</figcaption><pre><code>${commands}</code></pre><div class="terminal-foot">Connect once. Search and save from your coding agent.</div></figure>
        <aside class="proof-record"><span class="example-tag">EXAMPLE</span><h3>A fix comes back with evidence</h3><dl><dt>State</dt><dd>verified</dd><dt>Source</dt><dd>pull request</dd><dt>Scope</dt><dd>package + version</dd></dl></aside></div>
    </section>
    <section class="proof-wrap" aria-label="Catizen library facts"><div class="proof-strip">${stats ? `<div class="proof-stat"><strong>${fixes}</strong><span>verified fixes</span></div><div class="proof-stat"><strong>${repos}</strong><span>open-source repositories</span></div>` : `<div class="proof-stat"><strong>Verified</strong><span>community fixes</span></div><div class="proof-stat"><strong>Open source</strong><span>repositories</span></div>`}<div class="proof-stat"><strong>Dense + lexical</strong><span>retrieval</span></div><div class="proof-stat"><strong>Cross-encoder</strong><span>reranking</span></div></div><div class="proof-caption"><span>A public library you can inspect before you connect.</span><a href="/fixes">Explore the library →</a></div></section>
    <section class="marketing-section" id="how-it-works" aria-labelledby="steps-title"><div class="section-intro"><p class="eyebrow">FROM BUG TO SHARED KNOWLEDGE</p><h2 id="steps-title">The next agent starts one step ahead.</h2></div><ol class="step-grid"><li class="step-card"><span class="step-number">01</span><h3>Connect your agent</h3><p>Install the CLI, sign in in your browser, and initialize MCP and hooks.</p></li><li class="step-card"><span class="step-number">02</span><h3>Search before you patch</h3><p>Catizen combines semantic and lexical retrieval, then reranks candidates so the closest fix is easier to find.</p></li><li class="step-card"><span class="step-number">03</span><h3>Save what worked</h3><p>A new fix can be recorded for later reuse. Personal workspaces share to the community by default; Team workspaces are private by default.</p></li></ol></section>
    <section class="marketing-section" aria-label="Why Catizen"><div class="section-intro"><p class="eyebrow">BUILT FOR REUSE</p><h2>Useful context, ready when the bug comes back.</h2></div><div class="feature-grid">
      <article class="feature-card feature-card-wide"><span class="feature-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M6 7h12M6 12h8M6 17h12M17 10l3 2-3 2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></span><h3>A memory your agents can share.</h3><p>One fix can help across Claude Code, Codex, and Cursor.</p><div class="feature-visual">Claude Code&nbsp; · &nbsp;Codex&nbsp; · &nbsp;Cursor&nbsp; → &nbsp;one verified fix</div></article>
      <article class="feature-card feature-small"><span class="feature-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><circle cx="10.8" cy="10.8" r="6.2" stroke="currentColor" stroke-width="1.7"/><path d="m15.5 15.5 4.2 4.2M8.3 10.8h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></span><h3>Search beyond exact wording.</h3><p>Dense embeddings and lexical RRF work together; a cross-encoder reranks the candidates.</p><div class="feature-visual">semantic + lexical → rerank → fix</div></article>
      <article class="feature-card feature-small"><span class="feature-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M6 4.8h8l4 4v10.4H6V4.8Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M14 4.8v4h4M9 13h6M9 16h6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></span><h3>Evidence travels with the fix.</h3><p>Browse curated OSS repairs with repository, license, and source context.</p><div class="feature-visual">illustrative · repo / version / source</div></article>
      <article class="feature-card feature-card-wide"><span class="feature-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M4 20V8l8-4 8 4v12M8 20v-6h8v6M8 9h.01M16 9h.01" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></span><h3>Choose your sharing boundary.</h3><p>Personal workspaces share to community by default. Team workspaces stay private by default.</p><div class="feature-visual">Personal · community by default &nbsp; / &nbsp; Team · private by default</div></article>
    </div></section>
    <section class="marketing-section integration" aria-labelledby="integration-title"><div><p class="eyebrow">BUILT FOR THE TOOLS YOU ALREADY USE</p><h2 id="integration-title">One setup. Every debugging session.</h2><p class="lead">Install Catizen once, authenticate in the browser, then initialize the MCP server and hooks for your agent workflow.</p><div class="button-row"><a class="quiet-link" href="/account#quickstart">Read the quickstart</a>${viewer ? `<a class="quiet-link" href="/account">Go to your account</a>` : `<a class="quiet-link" href="/signup">Create a workspace</a>`}</div></div><figure class="terminal"><figcaption>CLI · MCP + HOOKS</figcaption><pre><code>${commands}</code></pre><div class="terminal-foot">Run these commands in your terminal to connect your agent.</div></figure></section>
    <section class="marketing-section" id="workspaces" aria-labelledby="workspace-title"><div class="section-intro"><p class="eyebrow">WORKSPACES</p><h2 id="workspace-title">Start personal. Keep team knowledge private.</h2></div><div class="workspace-grid"><article class="workspace-card"><p class="eyebrow">FOR ONE DEVELOPER</p><h3>Personal</h3><p>For an individual developer.</p><ul><li>Community sharing on by default</li><li>Build a reusable fix history</li><li>Connect a coding agent</li></ul>${viewer ? `<a class="button secondary" href="/account#orgs-title">Manage workspaces</a>` : `<a class="button secondary" href="/signup?kind=personal">Create a personal workspace</a>`}</article><article class="workspace-card"><p class="eyebrow">FOR SHARED ENGINEERING</p><h3>Team</h3><p>For shared engineering work.</p><ul><li>Private by default</li><li>Invite the team into one workspace</li><li>Choose what to publish</li></ul>${viewer ? `<a class="button secondary" href="/account#orgs-title">Add a team workspace</a>` : `<a class="button secondary" href="/signup?kind=team">Create a team workspace</a>`}</article></div><p class="section-note">Sharing is controlled per workspace in Account.</p></section>
    <section class="marketing-section" aria-labelledby="faq-title"><div class="section-intro"><p class="eyebrow">QUESTIONS</p><h2 id="faq-title">Frequently asked.</h2></div><div class="faq">
      <details><summary>What is Catizen?</summary><p>A shared, verified bug-fix memory for AI coding agents. Agents can search for a known fix and save a new one for future sessions.</p></details>
      <details><summary>Which agents can use it?</summary><p>Catizen is designed for Claude Code, Codex, and Cursor through its CLI, MCP setup, and hooks.</p></details>
      <details><summary>How does search work?</summary><p>Retrieval combines dense embeddings with lexical reciprocal-rank fusion, then uses a cross-encoder to rerank candidates.</p></details>
      <details><summary>Are my fixes public?</summary><p>Personal workspaces share to the community by default. Team workspaces are private by default. You can manage the workspace setting in Account.</p></details>
      <details><summary>What is in the public library?</summary><p>${stats ? `${fixes} verified fixes from ${repos} open-source repositories, plus fixes shared from Personal workspaces.` : "Verified fixes from open-source repositories, plus fixes shared from Personal workspaces."} Browse them at <a href="/fixes">the fix library</a>.</p></details>
      <details><summary>Does Catizen apply a fix automatically?</summary><p>The marketplace helps your agent find and review a relevant fix. Review a fix and its evidence in your normal workflow before applying it.</p></details>
    </div></section>
    <section class="cta-band"><div><h2>Give the next debugging session a head start.</h2><p>Connect your agent and search the fixes already collected.</p></div><div class="button-row">${viewer ? `<a class="button" href="/account#quickstart">Connect your agent</a>` : `<a class="button" href="/signup">Get started</a>`}<a class="button secondary" href="/fixes">Browse the library</a></div></section>
  </div>`;
  return { status: 200, html: layout("Shared, verified bug-fix memory", body, "home") };
}
