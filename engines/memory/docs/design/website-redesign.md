# Catizen marketplace website redesign

Design and copy handoff for the server-rendered marketplace. Build this with the existing TypeScript template strings and one CSS file; keep the HTML semantic and the interactions native. The direction is a **quiet developer workbench**: dark charcoal canvas, crisp rules, generous whitespace, compact mono labels, readable sans-serif copy, and one mint accent. Think the restraint of Linear/Resend/Vercel, with the product itself shown as terminal commands and verified-fix records. Use flat opaque surfaces throughout.

## Design system

UI/UX Pro Max search was run for `developer tool AI coding agent bug fix memory dark` (`--design-system`), then targeted typography, color, landing, and UX searches. Its relevant guidance was high contrast, clear focus, reduced motion, direct product proof, and 4–6 distinct feature cards. The exact palette below is a tuned, flat variant suited to this brand. Relative luminance contrast was computed using the WCAG 2.x formula: primary/muted/subtle text against each listed dark surface exceeds 4.5:1; dark button text on the mint fill is 14.85:1. Do not use the accent as small text on dark surfaces when a quieter neutral is appropriate; it passes, but is intentionally reserved for primary actions and verified states.

```css
:root {
  color-scheme: dark;
  --page: #0B0D0F;
  --surface: #111518;
  --surface-raised: #171D21;
  --surface-inset: #090B0D;
  --text: #F0F4F5;
  --text-muted: #AAB6BC;
  --text-subtle: #89979F;
  --border: #303B41;
  --border-strong: #46545B;
  --accent: #A3F5C4;
  --accent-hover: #B9F8D2;
  --accent-ink: #06130B;
  --success: #A3F5C4;
  --warning: #F7D58B;
  --danger: #FF9B9B;
  --info: #9CCBFF;

  --font-sans: Inter, Geist, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-mono: "JetBrains Mono", "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace;

  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --space-8: 32px;
  --space-10: 40px;
  --space-12: 48px;
  --space-16: 64px;
  --space-20: 80px;
  --space-24: 96px;

  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 14px;
  --radius-pill: 999px;
  --line: 1px solid var(--border);
  --line-strong: 1px solid var(--border-strong);
  --shadow-menu: 0 12px 32px rgb(0 0 0 / 28%);
  --shadow-card: 0 1px 2px rgb(0 0 0 / 20%);
  --ease-standard: cubic-bezier(.2, .7, .2, 1);
  --duration-fast: 120ms;
  --duration-normal: 180ms;
  --duration-slow: 260ms;
  --content-width: 1160px;
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    scroll-behavior: auto !important;
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
```

**Contrast evidence** (foreground against page / surface / raised surface): `--text` 17.58 / 16.57 / 15.37; `--text-muted` 9.39 / 8.85 / 8.21; `--text-subtle` 6.48 / 6.11 / 5.66; `--danger` 9.65 / 9.10 / 8.44; `--warning` 13.76 / 12.97 / 12.03; `--info` 11.50 / 10.84 / 10.05. Mint button text `#06130B` on `--accent`: 14.85. All exceed 4.5:1.

**Fonts:** use system-first stacks above so the page stays usable without a font request. Optional `<link rel="preconnect">` plus Google Fonts links for Inter and JetBrains Mono is an acceptable polish pass; do not use `@import` inside CSS. Display headings use sans, weight 600–650, tight tracking (`-.035em`); small section labels, CLI, IDs, counts, and status metadata use mono. Body is 16px / 1.6; never use tiny mono for paragraphs.

**Layout rules:** content max 1160px, 24px gutters desktop and 16px mobile; marketing sections 80–96px apart desktop and 56–64px mobile. App content max 1080px; dense data uses 14–15px text with at least 44px control height. Use 1px borders to define panels; cards stay flat and opaque. Use only small shadows for menus and popovers. Focus is a 2px outline in `--accent` with 2px offset. Links and buttons have 120–180ms color/border transitions. Keep the existing dark-only behavior.

## Landing page `/`

Use the section order below. The first screen should show the full headline, the two CTAs, and enough of the terminal demo to make the product legible without scrolling. Avoid fake customer logos, unverified testimonials, invented performance claims, or animated product theater.

### 1. Navbar

Sticky only after scroll if desired; 64px high, bottom border, opaque `--page`. Left: inline SVG mark + “Catizen”. Center/right links: “How it works”, “Fix library”, “For teams”. End actions: quiet “Sign in” and primary “Get started”. On narrow viewports collapse nav links into a native `<details>` menu; keep the brand and one CTA visible. Use `aria-current="page"` for active links.

### 2. Hero: statement + terminal proof

Eyebrow: **SHARED, VERIFIED BUG-FIX MEMORY**

Headline: **Fix it once. Give every agent the answer.**

Subhead: “Catizen gives coding agents a shared memory of verified fixes. Search what your team and the community have already solved, then save the next fix for the agent that comes after.”

Primary CTA: **Install Catizen** → `#install` (or signup if install anchor is not ready). Secondary CTA: **Browse 270 community fixes** → `/fixes`.

Add below buttons: “Works with Claude Code, Codex, and Cursor” as plain text, not as customer/partner logos.

Terminal panel label: `QUICKSTART · 3 COMMANDS`; copyable-looking but static code display:

```sh
npm install -g catizen
catizen auth login
catizen init --mcp --hooks
```

Panel footer: `Connect once. Search and save from your coding agent.` Add a neighboring compact example titled **A fix comes back with evidence** showing an illustrative record: `verified · source: pull request · scope: package + version`. Label it “Example” so this is not misread as a real record.

### 3. Credibility strip

Flat horizontal strip separated by borders, no logo cloud: **270 curated fixes** · **59 open-source repositories** · **Dense + lexical retrieval** · **Cross-encoder reranking**. Caption: “A public library you can inspect before you connect.” Link “Explore the library →”. Keep counts bound to current server data if available; do not hard-code stale counts in production.

### 4. How it works: three steps

Section eyebrow **FROM BUG TO SHARED KNOWLEDGE**, heading “The next agent starts one step ahead.” Three numbered cards in a row (stack on mobile), each with an inline SVG line icon and short body:

1. **Connect your agent** — “Install the CLI, sign in in your browser, and initialize MCP and hooks.”
2. **Search before you patch** — “Catizen combines semantic and lexical retrieval, then reranks candidates so the closest fix is easier to find.”
3. **Save what worked** — “A new fix can be recorded for later reuse. Personal workspaces share to the community by default; Team workspaces are private by default.”

### 5. Feature bento, four cards

Use a 12-column grid with one 7-column lead card and three 5/6-column cards, all one-pixel borders, no decorative glow. Each card contains one compact visual made from HTML/CSS or inline SVG, not a stock image.

- **A memory your agents can share.** “One fix can help across Claude Code, Codex, and Cursor.” Visual: three small agent labels entering a single memory record.
- **Search beyond exact wording.** “Dense embeddings and lexical RRF work together; a cross-encoder reranks the candidates.” Visual: three labeled stages `semantic + lexical → rerank → fix`.
- **Evidence travels with the fix.** “Browse curated OSS repairs with repository, license, and source context.” Visual: a sample record with repo, version, and source link fields, marked “illustrative”.
- **Choose your sharing boundary.** “Personal workspaces share to community by default. Team workspaces stay private by default.” Visual: two flat workspace cards, with defaults stated in text.

### 6. MCP / CLI integration

Split section: left copy; right code panel. Eyebrow **BUILT FOR THE TOOLS YOU ALREADY USE**. Heading “One setup. Every debugging session.” Copy: “Install Catizen once, authenticate in the browser, then initialize the MCP server and hooks for your agent workflow.” Use the exact three CLI commands from the hero. Below: text links “Read the quickstart” (account quickstart/docs target when available) and “Create a workspace” → `/signup`. Never imply the site auto-configures an agent without the user running the CLI.

### 7. Workspace cards: Personal vs Team

Heading “Start personal. Keep team knowledge private.” Two equal cards; no prices or plan limits unless product pricing is confirmed.

- **Personal** — “For an individual developer.” Bullets: “Community sharing on by default”, “Build a reusable fix history”, “Connect a coding agent”. CTA **Create a personal workspace** → `/signup?kind=personal`.
- **Team** — “For shared engineering work.” Bullets: “Private by default”, “Invite the team into one workspace”, “Choose what to publish”. CTA **Create a team workspace** → `/signup?kind=team`.

Small note under cards: “Sharing is controlled per workspace in Account.” Use native links/buttons; if kind query values are unsupported, signup should still clearly ask workspace type and server must ignore unsupported values safely.

### 8. FAQ

Use a divided `<details>/<summary>` accordion, one question per row, chevron as inline SVG, keyboard operable by default.

- **What is Catizen?** “A shared, verified bug-fix memory for AI coding agents. Agents can search for a known fix and save a new one for future sessions.”
- **Which agents can use it?** “Catizen is designed for Claude Code, Codex, and Cursor through its CLI, MCP setup, and hooks.”
- **How does search work?** “Retrieval combines dense embeddings with lexical reciprocal-rank fusion, then uses a cross-encoder to rerank candidates.”
- **Are my fixes public?** “Personal workspaces share to the community by default. Team workspaces are private by default. You can manage the workspace setting in Account.”
- **What is in the public library?** “270 curated fixes from 59 open-source repositories. Browse them at `/fixes`.”
- **Does Catizen apply a fix automatically?** “The marketplace helps your agent find and review a relevant fix. Review a fix and its evidence in your normal workflow before applying it.”

### 9. CTA band and footer

CTA band is a flat raised panel with border, left-aligned: **Give the next debugging session a head start.** “Connect your agent and search the fixes already collected.” Buttons: **Get started** → `/signup`; **Browse the library** → `/fixes`.

Footer: mark + “Shared, verified bug-fix memory for coding agents.” Link columns **Explore** (Fix library, Repositories, Run console, Repair review), **Workspace** (Sign up, Sign in, Account), **Learn** (Quickstart, Publish a fix). Only render destinations that exist; no `href="#"`. Bottom line: “© Catizen” and optional privacy / terms links only if real pages exist.

## Component patterns and HTML skeletons

These are structure references, not copied branding. Keep all examples framework-free and adapt them to server-rendered string templates. Every control uses native semantics and gets its label from text, not placeholder alone.

### Navbar / hero / terminal / proof strip

```html
<header class="site-nav"><a class="brand" href="/">[inline SVG] <span>Catizen</span></a>
  <nav aria-label="Main navigation"><a href="/fixes">Fix library</a><a href="/repositories">Repositories</a></nav>
  <div class="nav-actions"><a href="/login">Sign in</a><a class="button primary" href="/signup">Get started</a></div>
</header>
<section class="hero"><div class="hero-copy"><p class="eyebrow">SHARED, VERIFIED BUG-FIX MEMORY</p>
  <h1>Fix it once. Give every agent the answer.</h1><p class="lead">…</p>
  <div class="button-row"><a class="button primary" href="#install">Install Catizen</a><a class="button secondary" href="/fixes">Browse 270 community fixes</a></div></div>
  <figure class="terminal"><figcaption>QUICKSTART · 3 COMMANDS</figcaption><pre><code>…</code></pre></figure>
</section>
<section class="proof-strip" aria-label="Catizen library facts"><div><strong>270</strong><span>curated fixes</span></div><div>…</div></section>
```

### Steps, bento, integration, workspace cards, CTA, footer

```html
<section class="steps" aria-labelledby="steps-title"><p class="eyebrow">FROM BUG TO SHARED KNOWLEDGE</p><h2 id="steps-title">The next agent starts one step ahead.</h2>
  <ol class="step-grid"><li class="step-card"><span class="step-number">01</span><h3>Connect your agent</h3><p>…</p></li><!-- 02 and 03 --></ol>
</section>
<section class="feature-grid" aria-label="Why Catizen"><article class="feature-card feature-card-wide"><span class="icon">[inline SVG]</span><h3>Search beyond exact wording</h3><p>…</p><div class="feature-visual">semantic + lexical → rerank → fix</div></article><!-- other cards --></section>
<section class="integration"><div><p class="eyebrow">MCP + CLI</p><h2>One setup. Every debugging session.</h2><p>…</p></div><pre class="terminal"><code>…</code></pre></section>
<section class="workspace-grid"><article class="workspace-card"><p class="eyebrow">FOR ONE DEVELOPER</p><h3>Personal</h3><p>Community sharing on by default.</p><ul><li>…</li></ul><a class="button secondary" href="/signup">Create a personal workspace</a></article><!-- Team card --></section>
<section class="cta-band"><div><h2>Give the next debugging session a head start.</h2><p>…</p></div><a class="button primary" href="/signup">Get started</a></section>
<footer class="site-footer"><a class="brand" href="/">Catizen</a><nav aria-label="Footer">…</nav><small>© Catizen</small></footer>
```

### Search, filters, list/table, pagination, cards, badges

```html
<form class="search-row" action="/fixes" method="get" role="search">
  <label class="sr-only" for="fix-query">Search community fixes</label>
  <input id="fix-query" name="q" type="search" value="…" placeholder="Search fixes, errors, or repositories">
  <button class="button primary" type="submit">Search</button>
</form>
<div class="filter-chips" aria-label="Filter fixes">
  <a class="filter-chip" aria-current="page" href="/fixes?language=typescript">TypeScript <span class="chip-count">42</span></a>
  <a class="filter-chip" href="/fixes">Clear filters</a>
</div>
<div class="table-wrap"><table class="data-table"><caption class="sr-only">Community fixes</caption>
  <thead><tr><th scope="col">Fix</th><th scope="col">Repository</th><th scope="col">Language</th><th scope="col">Status</th></tr></thead>
  <tbody><tr><th scope="row"><a href="/fixes/…">…</a></th><td>…</td><td>…</td><td><span class="badge verified">Verified</span></td></tr></tbody>
</table></div>
<nav class="pagination" aria-label="Fix pages"><span>Showing 1–20 of 270</span><a class="button secondary" href="?page=1" rel="prev">Previous</a><a class="page-number" href="?page=2" aria-current="page">1</a><a class="page-number" href="?page=2">2</a><a class="button secondary" href="?page=2" rel="next">Next</a></nav>
<article class="fix-card"><div class="card-meta"><span class="badge verified">Verified</span><span class="mono">repo/name</span></div><h3><a href="/fixes/…">Fix title</a></h3><p>Short failure and repair summary.</p><div class="card-footer"><span>TypeScript</span><a href="/fixes/…">View fix →</a></div></article>
```

Use cards for library results if their title/summary/source detail needs more room; use tables for repositories and run history. On narrow screens either let `.table-wrap` scroll horizontally with an explicit visible edge hint or render each row as a labeled card. Do not let a wide table push the viewport wider. Filters are real links or buttons with selected state; do not use clickable `<div>` elements. Pagination preserves the current query and filters and announces current page.

### Forms, device code, settings, alerts, empty states

```html
<form class="auth-card" method="post" action="/login"><h1>Sign in to Catizen</h1>
  <div class="field"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required></div>
  <div class="field"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required></div>
  <button class="button primary" type="submit">Sign in</button><p>New to Catizen? <a href="/signup">Create an account</a></p>
</form>
<fieldset class="workspace-choice"><legend>Choose a workspace</legend><label class="choice-card"><input type="radio" name="kind" value="personal"><span><strong>Personal</strong><small>Community sharing on by default</small></span></label><label class="choice-card"><input type="radio" name="kind" value="team"><span><strong>Team</strong><small>Private by default</small></span></label></fieldset>
<form class="device-code-card" method="post" action="/auth/device"><p class="eyebrow">AUTHORIZE A CLI SESSION</p><h1>Enter your device code</h1><label for="device-code">Code shown in your terminal</label><input id="device-code" name="code" inputmode="text" autocomplete="one-time-code" required><p class="field-help">Keep this page open while you confirm the organization.</p><button class="button primary" type="submit">Continue</button></form>
<section class="settings-section"><div><h2>Community sharing</h2><p>Personal is on by default; Team is private by default.</p></div><form method="post" action="/account/org-sharing"><input type="hidden" name="orgId" value="…"><label class="switch-row"><input type="checkbox" name="share" value="1"><span>Share this workspace’s fixes with the community</span></label><button class="button secondary" type="submit">Save sharing setting</button></form></section>
<div class="notice notice-info" role="status"><strong>Workspace updated</strong><p>Your sharing preference has been saved.</p></div>
<div class="notice notice-error" role="alert"><strong>Could not sign in</strong><p>Check your email and password, then try again.</p></div>
<section class="empty-state"><span class="empty-icon">[inline SVG]</span><h2>No fixes match this search</h2><p>Try another error message or clear a filter.</p><a class="button secondary" href="/fixes">Clear filters</a></section>
```

Signup uses visible field labels for name, email, password, workspace name, and workspace type; show inline errors adjacent to the field with `aria-describedby` and `aria-invalid`. Keep server errors in a top alert and preserve safe non-sensitive field values. Device flow order: code check → authenticated user sees organization picker → approval summary → explicit **Authorize CLI session** button. Do not display a successful approval before the POST succeeds. For settings, native checkbox or radio semantics are preferred over a JS-only switch. Alerts include an icon only as a supplement to the text and use `role="alert"` only for urgent errors; use `role="status"` for routine success.

## Per-page layout specification

Shared authenticated-app frame: 64px top bar with mark, primary route links, active organization indicator and account menu; desktop app content max 1080px. Retain public links without implying login. On phones, simplify navigation and stack panels; never hide essential actions behind hover. Keep the full-page background flat.

| Route | Layout and key content |
|---|---|
| `/` | Marketing landing sections above. Public library counts, exact CLI quickstart, clear paths into `/fixes` and `/signup`. |
| `/fixes` | Page title and concise description; search row; filter chips (language, repository, license, verified state only where the backend supports them); result count; stacked fix cards or responsive table; query-preserving pagination; useful empty and API-unavailable states. Show source repository/license and evidence link on each result. |
| `/repositories` | Page heading, active-org context, count, then table: repository, fix count, latest activity if supplied, link to repository detail. Empty state explains that repositories appear after fixes are connected/published. If auth/API is unavailable, show a readable notice and sign-in action. |
| `/jobs` | “Run console” heading, small summary of run status counts only if supplied, then compact table/list of recent runs: ID, repository, state badge, started time, outcome. Filters use supported states only. Link each row to a run detail. |
| `/runs/:id` | Run detail route used by the server: status header, repository and timestamps, then readable event/evidence sections and related patch link. Keep long IDs copyable and wrapping safely. |
| `/patches` | “Repair review” lookup/search first, then patch review queue or empty state. Rows/cards expose patch identifier, repository, proposed fix summary, verification state and review action. Show success/failure as text plus color. |
| `/patches/:id` | Review detail with original failure, proposed diff in a scrollable `<pre><code>`, evidence/source panel, and explicit approve/reject actions if those actions exist. Keep controls separate from code and explain irreversible action before submit. |
| `/publish` | Split layout: publish/check form and guidance panel. Show validation rules, source/license fields, digest or fix selection, and a preview of exactly what becomes public. Explain the active workspace’s sharing default. Status response appears in a notice with next action. |
| `/login` | Narrow centered auth card, 420px max; clear sign-in headline, email/password labels, provider option only when configured, inline error, link to signup. Neutral low-noise background, no marketing clutter. |
| `/signup` | Auth card with personal/team selection as two radio cards, display name/email/password, workspace slug, default-sharing explanation under each workspace option. Preserve existing entered values after validation errors. Link to login. |
| `/auth/device` | Centered device authorization flow, code field prefilled from query when present, clear expiry/polling status if supplied, then organization picker as a labeled select or radio list, selected org summary, and explicit approve action. Explain that authorization returns to the CLI. |
| `/account` | Page heading + active workspace selector; quickstart panel with three CLI commands; organization list and create form; sharing setting with default callout; API/CLI sessions list with created/revoked status and revoke forms; community import action if available. Keep each concern in a bordered settings section and show success/error notices at the top. |

## Template sources and patterns used

These pages were reviewed for reusable structure; the spec borrows layout patterns only, never logos, copy, or branded imagery. Most examples are Tailwind-based; translate the geometry/semantics into plain CSS and HTML rather than adding Tailwind or JavaScript.

- UI/UX Pro Max skill (`/home/adithyan/.codex/skills/ui-ux-pro-max/SKILL.md`) — local design-system, typography/color, landing, and UX searches; dark developer-tool palette and high-contrast/accessibility guidance.
- [shadcn/ui Blocks](https://pro.shadcn.co/docs/blocks) — section-based assembly for nav, pricing, FAQ, footer; responsive block previews. The premium block catalog is a pattern reference, not a free-code claim.
- [shadcn Hero Blocks](https://www.shadcn.io/hero-block) — developer-tool hero structure: concise statement + CTA paired with code/terminal or product window proof.
- [shadcn Bento Blocks](https://www.shadcnblocks.com/blocks/bento) — asymmetrical, clearly bounded feature grid pattern.
- [HyperUI Marketing](https://hyperui.dev/components/marketing/) — free/open-source-style examples for headers, feature grids, logo/stat strips, pricing, FAQ, CTA, footer.
- [HyperUI Pricing](https://www.hyperui.dev/components/marketing/pricing/) — plan cards with included-feature list and one explicit action per card.
- [HyperUI FAQ](https://hyperui.dev/components/marketing/faqs/) — divided FAQ rows and chevron pattern; implement with native `<details>` for this no-JS site.
- [Flowbite Tables](https://flowbite.com/docs/components/tables/) — search/filter above table, clear header hierarchy, row structure, and horizontal overflow handling.
- [Flowbite Pagination](https://flowbite.com/docs/components/pagination/) — previous/next actions, page state, and result range patterns.
- [Flowbite Input fields](https://flowbite.com/docs/forms/input-field/) — visible labels, helper text, field grouping, and inline validation structure.
- [Flowbite Alerts](https://flowbite.com/docs/components/alerts/) — status icon plus explicit message and semantic alert role.
- [Preline Application UI blocks](https://preline.co/blocks/application-ui/) — filter bars, selectable cards/lists, form pages, and settings structures.
- [Cruip free templates on GitHub](https://github.com/cruip) — SaaS landing sequence and admin/dashboard composition as a hierarchy reference.
- [Vercel AI templates](https://vercel.com/templates/ai) — developer-facing integration/template ecosystem convention; no branded visual assets used.
- [Once UI landing guide](https://stack.once-ui.com/docs/guides/surfaces/landing) — shared header/footer and route-based marketing page composition.

## Anti-patterns to avoid

- **No gradients anywhere**: no linear/radial/conic gradients, gradient text, gradient borders, gradient masks, or gradient backgrounds.
- **No emoji icons.** Use small inline SVG icons (Lucide-style 24px viewBox, 1.75–2px stroke) with `aria-hidden="true"`; add text labels to controls.
- No glassmorphism, translucent blurred panels, neon glows, glow blobs, or text shadows.
- No fake user quotes, logo clouds, unverified usage claims, invented pricing, or unsupported feature claims.
- No giant empty hero, stock photography, animated counters, auto-playing carousels, scroll-jacking, or animation required to understand content.
- No placeholder-only labels, icon-only unlabeled controls, clickable divs, hover-only actions, or color-only status communication.
- No over-rounded pill buttons everywhere; reserve pill shape for small filter chips. Cards use 10–14px corners; controls are 6–10px.
- No full-width data tables that overflow mobile; no blank/cryptic error states; no current-page link that drops the active search/filter query.
- No third-party JS, CSS framework, icon font, build step, or frontend framework added for this redesign.
