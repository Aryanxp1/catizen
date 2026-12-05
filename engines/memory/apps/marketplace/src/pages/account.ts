import { escapeHtml, layout, notice } from "../html.ts";

// Self-serve account pages. Every function here returns a complete HTML document. The server chooses the status code,
// cookies, and redirects. Raw session tokens never reach these functions, and a newly minted API key is passed in once.

export type OrgKind = "personal" | "team";
export type Organization = {
  id: string;
  slug: string;
  role: string;
  kind?: OrgKind;
  shareFixesToCommunity?: boolean;
};
export type Me = {
  user: { id: string; email: string; displayName?: string | null; githubLogin?: string | null };
  activeOrgId: string | null;
  organizations: Organization[];
  sieProxyEnabled: boolean;
};
export type ApiKey = {
  id: string;
  label: string;
  tokenPrefix: string;
  scopes: string[] | string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

type AuthFrame = { csrfToken: string; error?: string; githubEnabled: boolean; authEnabled: boolean };

const SELF_SERVE_HINT = "Email sign-in is turned off on this API instance. Ask the operator to set CATIZEN_SELF_SERVE_AUTH=1 on the API server and restart it.";

// Text nodes need only &, <, and >. Keeping quotes literal lets copy-paste commands read as typed.
const escapeText = (value: unknown): string => String(value ?? "").replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[char]!));

const csrfField = (csrfToken: string): string => `<input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">`;

const errorBlock = (message?: string): string => message ? `<p class="notice-inline error" role="alert">${escapeHtml(message)}</p>` : "";

const githubLink = (enabled: boolean, next?: string): string => enabled
  ? `<a class="button github-button" href="/auth/github/start${next ? `?next=${encodeURIComponent(next)}` : ""}">Continue with GitHub</a><p class="divider" aria-hidden="true"><span>or use email</span></p>`
  : "";

const authUnavailable = (enabled: boolean): string => enabled ? "" : notice("Email sign-in is off", `<p>${escapeHtml(SELF_SERVE_HINT)}</p>`, "warning");

function formatTime(value: string | null | undefined): string {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return escapeHtml(value);
  const iso = date.toISOString();
  return `<time datetime="${escapeHtml(iso)}">${escapeHtml(iso.slice(0, 16).replace("T", " "))} UTC</time>`;
}

const scopeText = (scopes: ApiKey["scopes"]): string => {
  if (Array.isArray(scopes)) return scopes.length ? scopes.map((scope) => escapeHtml(scope)).join(", ") : "default";
  return scopes ? escapeHtml(scopes) : "default";
};

const orgKindLabel = (org: Organization): string => (org.kind === "personal" ? "Personal" : "Team");
const orgSharingOn = (org: Organization): boolean => org.shareFixesToCommunity === true;

export function loginPage({ csrfToken, error, githubEnabled, authEnabled, next }: AuthFrame & { next?: string }): string {
  const signupHref = next ? `/signup?next=${encodeURIComponent(next)}` : "/signup";
  const body = `<section class="auth-shell">
    <div class="auth-card">
      <p class="eyebrow">ACCOUNT ACCESS</p>
      <h1>Sign in</h1>
      <p class="lead">Sign in to connect the Catizen CLI, choose your organization, and manage workspaces.</p>
      ${errorBlock(error)}
      ${authUnavailable(authEnabled)}
      ${githubLink(githubEnabled, next)}
      <form method="post" action="/login" class="auth-form">
        ${csrfField(csrfToken)}
        ${next ? `<input type="hidden" name="next" value="${escapeHtml(next)}">` : ""}
        <fieldset class="form-grid" ${authEnabled ? "" : "disabled"}>
          <label class="field">Email
            <input name="email" type="email" autocomplete="username" required maxlength="254" placeholder="you@company.dev">
          </label>
          <label class="field">Password
            <input name="password" type="password" autocomplete="current-password" required maxlength="1024">
          </label>
          <button class="button" type="submit">Sign in</button>
        </fieldset>
      </form>
      <p class="auth-switch muted">New to Catizen? <a href="${escapeHtml(signupHref)}">Create a free workspace</a></p>
    </div>
  </section>`;
  return layout("Sign in", body);
}

export function signupPage({ csrfToken, error, githubEnabled, authEnabled, next, values = {} }: AuthFrame & {
  next?: string;
  values?: { email?: string; displayName?: string; orgSlug?: string; orgKind?: OrgKind };
}): string {
  const selectedKind: OrgKind = values.orgKind === "team" ? "team" : "personal";
  const loginHref = next ? `/login?next=${encodeURIComponent(next)}` : "/login";
  const body = `<section class="auth-shell">
    <div class="auth-card">
      <p class="eyebrow">NEW WORKSPACE</p>
      <h1>Create your workspace</h1>
      <p class="lead">Choose personal or team use. Then connect from your terminal with <code>catizen auth login</code>.</p>
      ${errorBlock(error)}
      ${authUnavailable(authEnabled)}
      ${githubLink(githubEnabled, next)}
      <form method="post" action="/signup" class="auth-form">
        ${csrfField(csrfToken)}
        ${next ? `<input type="hidden" name="next" value="${escapeHtml(next)}">` : ""}
        <fieldset class="form-grid" ${authEnabled ? "" : "disabled"}>
          <div class="field">
            <span>Workspace type</span>
            <div class="choice-grid" role="radiogroup" aria-label="Workspace type">
              <label class="choice-card">
                <input type="radio" name="orgKind" value="personal"${selectedKind === "personal" ? " checked" : ""}>
                <span class="choice-card-body">
                  <span class="choice-card-head">Personal <span class="status verified">Community sharing ON</span></span>
                  <p class="choice-card-desc">For solo projects. Verified fixes you save are anonymized and shared with the community library by default (you can turn this off anytime).</p>
                </span>
              </label>
              <label class="choice-card">
                <input type="radio" name="orgKind" value="team"${selectedKind === "team" ? " checked" : ""}>
                <span class="choice-card-body">
                  <span class="choice-card-head">Team <span class="status neutral">Private by default</span></span>
                  <p class="choice-card-desc">For company or private team repositories. Saved fixes stay private to your organization with community sharing off by default.</p>
                </span>
              </label>
            </div>
          </div>
          <label class="field">Email
            <input name="email" type="email" autocomplete="username" required maxlength="254" value="${escapeHtml(values.email ?? "")}">
          </label>
          <label class="field">Display name <span class="hint">optional</span>
            <input name="displayName" type="text" autocomplete="name" maxlength="80" value="${escapeHtml(values.displayName ?? "")}">
          </label>
          <label class="field">Password <span class="hint">at least 8 characters</span>
            <input name="password" type="password" autocomplete="new-password" required minlength="8" maxlength="1024">
          </label>
          <label class="field">Workspace slug <span class="hint">optional, for example acme-eng</span>
            <input name="orgSlug" type="text" autocomplete="off" maxlength="63" placeholder="acme-eng" value="${escapeHtml(values.orgSlug ?? "")}">
          </label>
          <button class="button" type="submit">Create workspace</button>
        </fieldset>
      </form>
      <p class="auth-switch muted">Already have an account? <a href="${escapeHtml(loginHref)}">Sign in</a></p>
    </div>
  </section>`;
  return layout("Create workspace", body);
}

export function devicePage({
  csrfToken,
  me,
  userCode,
  clientLabel,
  selectedOrgId,
  error,
  done,
}: {
  csrfToken: string;
  me: Me;
  userCode: string;
  clientLabel?: string;
  selectedOrgId?: string | null;
  error?: string;
  done?: { status: "approved"; org: Organization } | { status: "denied" };
}): string {
  const name = me.user.displayName || me.user.email;
  if (done?.status === "approved") {
    const sharingNote = orgSharingOn(done.org)
      ? "Community sharing is ON for this workspace. Verified fixes you save are anonymized and shared with the community library."
      : "Community sharing is OFF for this workspace. Saved fixes stay private to your organization.";
    const body = `<section class="auth-shell">
      <div class="auth-card">
        <p class="eyebrow">CLI AUTHORIZED</p>
        <h1>You're signed in</h1>
        <p class="lead">Your terminal is now connected to <strong>${escapeHtml(done.org.slug)}</strong> (${escapeHtml(orgKindLabel(done.org))}).</p>
        <p class="notice-inline" role="status">${escapeHtml(sharingNote)}</p>
        <p class="muted">You can close this tab and return to your terminal.</p>
        <p class="auth-switch"><a class="button secondary" href="/account">Open account settings</a></p>
      </div>
    </section>`;
    return layout("CLI authorized", body, "account");
  }
  if (done?.status === "denied") {
    const body = `<section class="auth-shell">
      <div class="auth-card">
        <p class="eyebrow">CLI REQUEST DENIED</p>
        <h1>Sign-in cancelled</h1>
        <p class="lead">No CLI access was granted. You can close this tab.</p>
        <p class="auth-switch"><a class="button secondary" href="/account">Back to account</a></p>
      </div>
    </section>`;
    return layout("CLI sign-in cancelled", body, "account");
  }

  const activeChoice = selectedOrgId || me.activeOrgId || me.organizations[0]?.id || "";
  const orgChoices = me.organizations.map((org) => {
    const checked = org.id === activeChoice;
    const sharing = orgSharingOn(org);
    return `<label class="choice-card">
      <input type="radio" name="orgId" value="${escapeHtml(org.id)}"${checked ? " checked" : ""} required>
      <span class="choice-card-body">
        <span class="choice-card-head">
          <span class="mono">${escapeHtml(org.slug)}</span>
          <span class="role-badge">${escapeHtml(orgKindLabel(org))}</span>
          <span class="status ${sharing ? "verified" : "neutral"}">${sharing ? "Community sharing ON" : "Private · sharing OFF"}</span>
        </span>
        <p class="choice-card-desc">${sharing
          ? "Verified bug fixes saved in this workspace are anonymized and contributed to the public Catizen library by default."
          : "Bug fixes saved in this workspace stay private to your organization."}</p>
      </span>
    </label>`;
  }).join("");

  const codeDisplay = userCode
    ? `<div class="device-code-box" aria-label="Device verification code">${escapeHtml(userCode)}</div>
       <input type="hidden" name="userCode" value="${escapeHtml(userCode)}">`
    : `<label class="field">Terminal code
        <input name="userCode" type="text" required maxlength="12" autocomplete="off" placeholder="ABCD-EFGH" value="${escapeHtml(userCode)}">
       </label>`;

  const body = `<section class="auth-shell">
    <div class="auth-card">
      <p class="eyebrow">CLI SIGN-IN · ${escapeHtml(name)}</p>
      <h1>Authorize Catizen CLI</h1>
      <p class="lead">${clientLabel ? `Confirm that <strong>${escapeHtml(clientLabel)}</strong> should connect and pick the organization it will use.` : "Verify the code from your terminal and choose which organization to connect."}</p>
      ${errorBlock(error)}
      <form method="post" action="/auth/device" class="auth-form">
        ${csrfField(csrfToken)}
        <div class="form-grid">
          ${codeDisplay}
          ${me.organizations.length
            ? `<div class="field">
                <span>Choose organization</span>
                <div class="choice-grid" role="radiogroup" aria-label="Choose organization">${orgChoices}</div>
              </div>`
            : `<p class="notice-inline error">You don't have an organization yet. <a href="/account">Create one in Account</a> first.</p>`}
          <div class="device-actions">
            <button class="button" type="submit" name="decision" value="approve"${me.organizations.length ? "" : " disabled"}>Authorize CLI</button>
            <button class="button secondary" type="submit" name="decision" value="deny">Deny</button>
          </div>
        </div>
      </form>
      <p class="auth-switch muted">Need a separate team or personal workspace? <a href="/account">Manage organizations</a></p>
    </div>
  </section>`;
  return layout("Authorize CLI", body, "account");
}

function quickstart(sieProxyEnabled: boolean): string {
  const sie = sieProxyEnabled
    ? `<span class="status verified">Hosted SIE proxy active</span> Embedding and reranking run on the hosted proxy, so no local Docker or SIE setup is needed.`
    : `<span class="status neutral">Hosted SIE proxy off</span> This API instance does not proxy SIE. Retrieval needs a local SIE setup.`;
  return `<section class="detail-panel quickstart" id="quickstart" aria-labelledby="quickstart-title">
    <p class="eyebrow">60-SECOND SETUP · NO API KEYS NEEDED</p>
    <h2 id="quickstart-title">MCP quickstart</h2>
    <p class="muted quickstart-sie">${sie}</p>
    <pre class="quickstart-pre" tabindex="0" aria-label="MCP quickstart commands"><code>npm install -g catizen
catizen auth login
catizen init --mcp --hooks
catizen doctor --mcp</code></pre>
    <p class="muted"><code>catizen auth login</code> opens your browser to sign in and pick your organization—no manual API key copying or shell exports required.</p>
  </section>`;
}

function organizationsPanel(me: Me, csrfToken: string): string {
  const items = me.organizations.map((org) => {
    const active = org.id === me.activeOrgId;
    const roleClass = ["admin", "reviewer", "member"].includes(org.role) ? org.role : "member";
    const sharing = orgSharingOn(org);
    const kindBadge = `<span class="role-badge">${escapeHtml(orgKindLabel(org))}</span>`;
    const shareBadge = `<span class="status ${sharing ? "verified" : "neutral"}">${sharing ? "Sharing ON" : "Private"}</span>`;
    const shareToggle = org.role === "admin"
      ? `<form method="post" action="/account/org-sharing" class="inline-form">${csrfField(csrfToken)}<input type="hidden" name="orgId" value="${escapeHtml(org.id)}"><input type="hidden" name="share" value="${sharing ? "0" : "1"}"><button class="button secondary compact" type="submit">${sharing ? "Turn sharing off" : "Turn sharing on"}</button></form>`
      : "";
    const action = active
      ? `<span class="status verified">active</span>`
      : `<form method="post" action="/account/active-org" class="inline-form">${csrfField(csrfToken)}<input type="hidden" name="orgId" value="${escapeHtml(org.id)}"><button class="button secondary compact" type="submit" aria-label="Switch to ${escapeHtml(org.slug)}">Switch</button></form>`;
    return `<li><span class="org-slug">${escapeHtml(org.slug)}</span>${kindBadge}${shareBadge}<span class="role-badge role-${roleClass}">${escapeHtml(org.role)}</span>${shareToggle}${action}</li>`;
  }).join("");
  return `<section class="detail-panel" aria-labelledby="orgs-title">
    <p class="eyebrow">WORKSPACES</p>
    <h2 id="orgs-title">Organizations</h2>
    ${me.organizations.length ? `<ul class="org-list">${items}</ul>` : `<p class="muted">You are not a member of an organization yet.</p>`}
    <form method="post" action="/account/orgs" class="inline-form create-org" aria-label="Create organization">
      ${csrfField(csrfToken)}
      <label class="field">Workspace slug
        <input name="slug" type="text" required maxlength="63" autocomplete="off" placeholder="acme-eng">
      </label>
      <label class="field">Type
        <select name="kind" class="org-kind-select">
          <option value="team" selected>Team (private)</option>
          <option value="personal">Personal (sharing on)</option>
        </select>
      </label>
      <button class="button secondary" type="submit">Create organization</button>
    </form>
  </section>`;
}

function tokensPanel(me: Me, tokens: ApiKey[], csrfToken: string): string {
  const active = me.organizations.find((org) => org.id === me.activeOrgId);
  const mint = active
    ? `<form method="post" action="/account/tokens" class="inline-form mint-form" aria-label="Mint new API key">
        ${csrfField(csrfToken)}
        <label class="field">Key label
          <input name="label" type="text" required maxlength="80" autocomplete="off" placeholder="ci-runner">
        </label>
        <button class="button secondary" type="submit">Mint CI API key</button>
      </form>`
    : `<p class="notice-inline">Create or switch to an organization before minting API keys.</p>`;
  const rows = tokens.map((token) => {
    const revoked = Boolean(token.revokedAt);
    const status = revoked ? `<span class="status danger">revoked</span>` : `<span class="status verified">active</span>`;
    const action = revoked ? "" : `<form method="post" action="/account/tokens/revoke" class="inline-form">${csrfField(csrfToken)}<input type="hidden" name="tokenId" value="${escapeHtml(token.id)}"><button class="button secondary compact" type="submit" aria-label="Revoke ${escapeHtml(token.label)}">Revoke</button></form>`;
    return `<tr><th scope="row">${escapeHtml(token.label)}</th><td class="mono">${escapeHtml(token.tokenPrefix)}…</td><td>${scopeText(token.scopes)}</td><td>${formatTime(token.createdAt)}</td><td>${formatTime(token.lastUsedAt)}</td><td>${status}</td><td>${action}</td></tr>`;
  }).join("");
  const table = tokens.length
    ? `<div class="table-wrap"><table class="data-table"><caption class="sr-only">Connected CLI sessions and API keys for the active organization</caption><thead><tr><th scope="col">Label</th><th scope="col">Prefix</th><th scope="col">Scopes</th><th scope="col">Created</th><th scope="col">Last used</th><th scope="col">Status</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead><tbody>${rows}</tbody></table></div>`
    : `<div class="empty-state"><span class="empty-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><rect x="4" y="5" width="16" height="14" rx="2" stroke="currentColor" stroke-width="1.6"/><path d="M8 10h8M8 14h5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></span><h3>No connected devices or API keys yet</h3><p>Run <code>catizen auth login</code> to connect automatically, or mint a CI key above for headless runners.</p></div>`;
  return `<section class="detail-panel" aria-labelledby="tokens-title">
    <p class="eyebrow">CONNECTED DEVICES &amp; CI KEYS</p>
    <h2 id="tokens-title">CLI sessions &amp; API tokens</h2>
    <p class="muted">Devices signed in via <code>catizen auth login</code> for ${active ? `<strong>${escapeHtml(active.slug)}</strong>` : "your active workspace"} appear here and can be revoked anytime. Manual keys are optional for CI/headless use.</p>
    ${mint}
    ${table}
  </section>`;
}

function communityPanel(csrfToken: string, hasOrganization: boolean): string {
  return `<section class="detail-panel community-panel" aria-labelledby="community-title">
    <p class="eyebrow">OPEN SOURCE</p>
    <h2 id="community-title">Community fix library</h2>
    <p class="muted">Browse verified fixes from open-source projects and the community, or import them into the active workspace for MCP search.</p>
    <div class="inline-form"><a class="button secondary" href="/fixes">Browse fix library</a>
      <form method="post" action="/account/import-community" class="inline-form">
        ${csrfField(csrfToken)}
        <button class="button" type="submit"${hasOrganization ? "" : " disabled"}>Import community fixes</button>
      </form>
    </div>
    ${hasOrganization ? "" : `<p class="muted">Create or switch to a workspace before importing fixes.</p>`}
  </section>`;
}

export function accountPage({ csrfToken, me, tokens, newToken, flash, error, publicApiUrl }: {
  csrfToken: string;
  me: Me;
  tokens: ApiKey[];
  newToken?: string;
  flash?: string;
  error?: string;
  publicApiUrl: string;
}): string {
  const active = me.organizations.find((org) => org.id === me.activeOrgId);
  const name = me.user.displayName || me.user.email;
  const reveal = newToken
    ? `<section class="token-reveal" aria-labelledby="reveal-title" role="status">
        <p class="eyebrow">NEW CI API KEY</p>
        <h2 id="reveal-title">Copy this key now — it will not be shown again.</h2>
        <pre class="token-value" tabindex="0" aria-label="New API key"><code>${escapeText(newToken)}</code></pre>
        <pre class="quickstart-pre" tabindex="0" aria-label="CI environment variables"><code>export CATIZEN_API_URL="${escapeText(publicApiUrl)}"
export CATIZEN_API_TOKEN="${escapeText(newToken)}"</code></pre>
      </section>`
    : "";
  const body = `<section class="page-heading account-heading">
      <p class="eyebrow">ACCOUNT &amp; WORKSPACES</p>
      <h1>${escapeHtml(name)}</h1>
      <p class="lead">${escapeHtml(me.user.email)}${me.user.githubLogin ? ` · GitHub <span class="mono">@${escapeHtml(me.user.githubLogin)}</span>` : ""}</p>
      <div class="identity-row">
        ${active ? `<span class="status verified">Active org · ${escapeHtml(active.slug)} (${escapeHtml(orgKindLabel(active))})</span>` : `<span class="status review">No active organization</span>`}
        ${active ? `<span class="status ${orgSharingOn(active) ? "verified" : "neutral"}">${orgSharingOn(active) ? "Community sharing ON" : "Private · sharing OFF"}</span>` : ""}
        <form method="post" action="/logout" class="inline-form">${csrfField(csrfToken)}<button class="button secondary compact" type="submit">Sign out</button></form>
      </div>
    </section>
    ${flash ? `<p class="notice-inline" role="status">${escapeHtml(flash)}</p>` : ""}
    ${errorBlock(error)}
    ${reveal}
    ${quickstart(me.sieProxyEnabled)}
    ${communityPanel(csrfToken, Boolean(active))}
    <div class="account-grid">
      ${organizationsPanel(me, csrfToken)}
      ${tokensPanel(me, tokens, csrfToken)}
    </div>`;
  return layout("Account", body, "account");
}

// Mapping from API results to inline copy. Upstream bodies are never shown, only these fixed sentences.
export type MessageContext = "login" | "signup" | "github" | "org" | "switch" | "token" | "revoke" | "device" | "sharing";

export function apiMessage(context: MessageContext, status: number, code?: string): string {
  if (code && /DISABLED/i.test(code)) return "Self-serve auth is disabled on this API instance. Set CATIZEN_SELF_SERVE_AUTH=1 on the API server.";
  if (status === 429) return "Too many attempts. Wait a minute and try again.";
  if (status === 502 || status === 503 || status === 504) return "The API is unavailable right now. Try again shortly.";
  switch (context) {
    case "login":
      if (status === 401 || status === 400 || status === 422) return "Invalid email or password.";
      break;
    case "signup":
      if (status === 409 || code === "EMAIL_TAKEN") return "Email already registered. Sign in instead.";
      if (status === 400 || status === 422) return "Check the fields. Passwords need at least 8 characters.";
      break;
    case "github":
      if (status === 401 || status === 400 || status === 422) return "GitHub sign-in could not be completed. Start again.";
      break;
    case "org":
      if (status === 409 || code === "SLUG_TAKEN") return "That workspace slug is already taken.";
      if (status === 400 || status === 422) return "Use 1 to 63 lowercase letters, digits, or dashes for the slug.";
      if (status === 403) return "Your role does not allow creating organizations here.";
      break;
    case "switch":
      if (status === 403 || status === 404) return "You are not a member of that organization.";
      break;
    case "sharing":
      if (status === 403) return "Only organization admins can change community sharing.";
      if (status === 400 || status === 422) return "Community sharing setting could not be updated.";
      break;
    case "device":
      if (status === 404 || code === "DEVICE_CODE_INVALID") return "This CLI sign-in code is invalid, already used, or expired. Run catizen auth login again.";
      if (status === 403) return "You are not a member of that organization.";
      if (status === 400 || status === 422) return "Enter the 8-character code shown in your terminal and pick an organization.";
      break;
    case "token":
      if (status === 403) return "Your role in the active organization cannot mint API keys.";
      if (status === 400 || status === 422) return "Enter a label of up to 80 characters.";
      break;
    case "revoke":
      if (status === 403 || status === 404) return "That key could not be revoked. It may already be gone.";
      break;
  }
  if (status === 401) return "Your session expired. Sign in again.";
  return "The request could not be completed. Try again.";
}
