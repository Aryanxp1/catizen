import { readFile } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { RegistryError } from "./registry-client.ts";

const css = await readFile(new URL("./style.css", import.meta.url), "utf8");

export type Page = { status: number; html: string; location?: string; cookies?: string[] };
export type Section = "home" | "explore" | "fixes" | "repositories" | "jobs" | "patches" | "publish" | "account";

export const escapeHtml = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]!));

export function statusClass(state: unknown): string {
  const normalized = String(state ?? "").trim().toLowerCase();
  if (["published", "verified", "succeeded", "pass", "ready", "enforced", "approved", "done"].includes(normalized)) return "verified";
  if (["review", "needs_review", "unknown", "pending_review", "waiting_approval", "pending", "partial", "inconclusive", "not_enforced", "unconfirmed"].includes(normalized)) return "review";
  if (["confirmed", "revoked", "failed", "fail", "denied"].includes(normalized)) return "danger";
  return "neutral";
}

export function badge(state: unknown, label?: string): string {
  const text = (label ?? String(state ?? "").replaceAll("_", " ")).trim() || "Status unavailable";
  return `<span class="status ${statusClass(state)}">${escapeHtml(text)}</span>`;
}

const mark = `<svg viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M16 3.5 27 10v12L16 28.5 5 22V10l11-6.5Z" stroke="currentColor" stroke-width="1.8"/><path d="M11 18.5V13l5-3 5 3v5.5l-5 3-5-3Z" stroke="currentColor" stroke-width="1.8"/><path d="M16 10v11.5M11 13l10 5.5" stroke="currentColor" stroke-width="1.4"/></svg>`;

function footer(): string {
  return `<footer class="site-footer"><div class="footer-top"><div class="footer-brand"><a class="brand" href="/">${mark}<span>Catizen</span></a><p>Shared, verified bug-fix memory for coding agents.</p></div>
    <nav class="footer-col" aria-label="Product"><h2>Product</h2><a href="/fixes">Fix library</a><a href="/#how-it-works">How it works</a><a href="/#workspaces">Personal &amp; Team</a></nav>
    <nav class="footer-col" aria-label="Workspace"><h2>Workspace</h2>${currentViewer() ? `<a href="/account">Account</a><a href="/account#quickstart">Connect your agent</a>` : `<a href="/signup">Sign up</a><a href="/login">Sign in</a><a href="/account">Account</a>`}</nav>
    <nav class="footer-col" aria-label="Learn"><h2>Learn</h2><a href="/account#quickstart">Quickstart</a><a href="https://www.npmjs.com/package/catizen">npm package</a><a href="https://github.com/aryanvishwakarma/catizen">GitHub</a></nav></div><div class="footer-bottom">© Catizen</div></footer>`;
}

/** The signed-in user for the current request, if any. Set by the server around each request so every page's nav reflects it. */
export type Viewer = { name: string; email: string; orgName?: string };
export const viewerContext = new AsyncLocalStorage<Viewer | undefined>();
/** The signed-in user for the request being rendered, or undefined for anonymous visitors. */
export const currentViewer = (): Viewer | undefined => viewerContext.getStore();

function initials(name: string): string {
  const parts = name.trim().split(/[\s@._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts[1]?.[0] ?? "")).toUpperCase();
}

export function layout(title: string, body: string, section?: Section): string {
  const home = section === "home";
  const viewer = viewerContext.getStore();
  const links = home
    ? `<a href="/#how-it-works">How it works</a><a href="/fixes">Fix library</a><a href="/#workspaces">For teams</a>`
    : `<a href="/#how-it-works">How it works</a><a href="/fixes"${section === "fixes" ? ' aria-current="page"' : ""}>Fix library</a><a href="/#workspaces">For teams</a>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>${escapeHtml(title)} · Catizen</title>
  <meta name="description" content="Shared, verified bug-fix memory for coding agents.">
  <style>${css}</style>
</head>
<body>
  <a class="skip-link" href="#main">Skip to content</a>
  <header class="site-nav">
    <a class="brand" href="/" aria-label="Catizen home">${mark}<span>Catizen</span></a>
    <nav aria-label="Main navigation">${links}</nav>
    <details class="nav-menu"><summary aria-label="Open navigation">Menu</summary><nav aria-label="Mobile navigation">${links}${viewer ? `<a href="/account">Signed in as ${escapeHtml(viewer.name)}</a>` : `<a href="/login">Sign in</a><a href="/account">Account</a>`}</nav></details>
    <div class="nav-actions">${viewer
      ? `<a class="nav-user" href="/account" title="${escapeHtml(viewer.email)}"><span class="nav-avatar" aria-hidden="true">${escapeHtml(initials(viewer.name))}</span><span class="nav-user-text"><span class="nav-user-name">${escapeHtml(viewer.name)}</span>${viewer.orgName ? `<span class="nav-user-org">${escapeHtml(viewer.orgName)}</span>` : ""}</span></a>`
      : `<a href="/login">Sign in</a><a class="button" href="/signup">Get started</a>`}</div>
  </header>
  <main id="main" tabindex="-1">${home ? body : `<div class="page-shell">${body}</div>`}</main>
  ${footer()}
</body>
</html>`;
}

export function notice(heading: string, bodyHtml: string, kind: "error" | "warning" | "info" = "info"): string {
  const role = kind === "error" ? ' role="alert"' : "";
  return `<section class="notice ${kind}"${role}><h1>${escapeHtml(heading)}</h1>${bodyHtml}</section>`;
}

export function notFound(subject: string): Page {
  return {
    status: 404,
    html: layout(`${subject} not found`, notice(`${subject} not found`, `<p>No record matches this link in the registry.</p><a class="button" href="/explore">Back to Explore</a>`), undefined),
  };
}

export function tokenRequired(subject: string): Page {
  return {
    status: 503,
    html: layout(`${subject} · API token`, `<section class="notice warning" aria-labelledby="token-title"><p class="eyebrow">ORGANIZATION VIEW</p><h1 id="token-title">Organization views need an API token</h1><p>${escapeHtml(subject)} reads organization data from the registry API. Set <code>CATIZEN_MARKETPLACE_API_TOKEN</code> on the marketplace server to a bearer token with the <code>read</code> scope, then restart the marketplace.</p><p class="muted">Public pages such as Explore and Publish work without a token.</p><a class="button secondary" href="/explore">Back to Explore</a></section>`),
  };
}

/** Maps a failed registry call to a distinct status and message. Upstream bodies are never shown. */
export function upstreamProblem(error: unknown, subject: string): { status: number; heading: string; message: string } {
  const upstream = error instanceof RegistryError ? error.status : 0;
  switch (upstream) {
    case 404:
      return { status: 404, heading: `${subject} not found`, message: "No record matches this link in the registry." };
    case 410:
      return { status: 410, heading: `${subject} is no longer available`, message: "The registry returned HTTP 410. The record was revoked or removed." };
    case 401:
      return { status: 502, heading: "Registry rejected the marketplace token", message: "The registry answered HTTP 401 to the marketplace API token. Check CATIZEN_MARKETPLACE_API_TOKEN on the marketplace server." };
    case 403:
      return { status: 502, heading: "Marketplace token lacks read access", message: "The registry answered HTTP 403. The token in CATIZEN_MARKETPLACE_API_TOKEN needs the read scope." };
    case 422:
      return { status: 422, heading: "Request rejected", message: "The registry rejected a parameter in this request." };
    default:
      return { status: 503, heading: "Registry unavailable", message: "The registry could not answer this request. Try again later." };
  }
}

export function upstreamPage(error: unknown, subject: string, section?: Section): Page {
  const problem = upstreamProblem(error, subject);
  const kind = problem.status === 404 ? "info" : "error";
  return {
    status: problem.status,
    html: layout(problem.heading, notice(problem.heading, `<p>${escapeHtml(problem.message)}</p><a class="button" href="/explore">Back to Explore</a>`, kind), section),
  };
}
