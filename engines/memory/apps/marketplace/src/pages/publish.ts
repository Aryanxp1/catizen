import { badge, escapeHtml, layout, notice, type Page, upstreamProblem } from "../html.ts";
import { digestPattern, registryGet, RegistryError } from "../registry-client.ts";

// The wizard is read-only. Its only registry call is the public GET for one version digest; every write is
// shown as a command for the user to run with the right role token.

type PublicVersion = {
  id: string;
  version: string;
  digest: string;
  title: string;
  failureFamily: string;
  level: number;
  state: string;
};

type Lookup =
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "found"; version: PublicVersion; revoked: boolean }
  | { kind: "not_public" }
  | { kind: "failed"; heading: string; message: string };

const levelNames: Record<number, string> = { 2: "Source validated", 3: "Transferred", 4: "Generalized" };
const placeholder = "sha256:YOUR_DIGEST";
const apiOrigin = new URL(process.env.CATIZEN_MARKETPLACE_API_PUBLIC_URL ?? "http://127.0.0.1:4100");
if (apiOrigin.protocol !== "http:" && apiOrigin.protocol !== "https:") {
  throw new Error("CATIZEN_MARKETPLACE_API_PUBLIC_URL must use HTTP or HTTPS");
}

const steps = [
  { title: "Create a draft", route: "POST /api/v1/versions", scope: "registry:write", detail: "Submit the manifest. The registry returns the digest, and an identical manifest returns the existing digest." },
  { title: "Qualify at Level 2 or higher", route: "Qualification records", scope: "", detail: "Publication is refused with L2_REQUIRED until a qualifying record exists. Only Level 2 or higher versions appear in public views." },
  { title: "Submit for review", route: "POST /api/v1/versions/:digest/transitions", scope: "registry:write", detail: "Only drafts move to pending_review. Send If-Match with the version digest." },
  { title: "Approve as a second person", route: "POST /api/v1/approvals", scope: "registry:approve", detail: "A reviewer or admin who is not the publisher creates a short-lived approval for the publisher and this exact digest." },
  { title: "Publish", route: "POST /api/v1/versions/:digest/transitions", scope: "registry:write", detail: "Send the approvalId as the publisher. The registry requires Level 2 or higher, a separate approver, and a signed change record." },
];

function lookupPanel(lookup: Lookup): string {
  switch (lookup.kind) {
    case "empty":
      return `<p class="muted">Enter a version digest to check its public state, qualification level, and the lifecycle steps that remain.</p>`;
    case "invalid":
      return notice("Enter a full digest", `<p>A digest is <code>sha256:</code> followed by 64 lowercase hexadecimal characters.</p>`, "error");
    case "not_public":
      return notice("Not visible in the public registry", `<p>No public version matches this digest. Drafts, versions in review, and versions without a Level 2 or higher qualification are not public, so this page cannot show their state.</p>`, "warning");
    case "failed":
      return notice(lookup.heading, `<p>${escapeHtml(lookup.message)}</p>`, "error");
    case "found": {
      const version = lookup.version;
      const level = Number(version.level);
      const levelText = Number.isInteger(level) && level >= 2 ? `L${level} · ${levelNames[level] ?? "Qualified"}` : "Not qualified";
      const family = String(version.failureFamily ?? "").replaceAll("_", " ");
      return `<section class="detail-panel lookup-result" aria-live="polite">
        <div class="lookup-head"><div><p class="eyebrow">${escapeHtml(version.id)} · ${escapeHtml(version.version)}</p><h2>${escapeHtml(version.title)}</h2></div>${badge(lookup.revoked ? "revoked" : version.state)}</div>
        <dl class="meta-grid"><div><dt>Current state</dt><dd>${badge(lookup.revoked ? "revoked" : version.state)}</dd></div><div><dt>Qualification</dt><dd>${escapeHtml(levelText)}</dd></div><div><dt>Failure family</dt><dd>${escapeHtml(family)}</dd></div></dl>
        ${lookup.revoked ? `<p class="muted">Revoked versions cannot return to publication. Create and publish a new version instead.</p>` : ""}
        <p class="muted">Pinned digest <code>${escapeHtml(version.digest)}</code></p>
      </section>`;
    }
  }
}

function stepList(lookup: Lookup): string {
  const summary = lookup.kind === "found"
    ? `<p class="muted">The public state is ${escapeHtml(lookup.revoked ? "revoked" : lookup.version.state)}, which is only reachable after a review and a separate approval. Remaining steps: none.</p>`
    : lookup.kind === "not_public"
      ? `<p class="muted">The public view cannot confirm these steps. Treat each one as remaining until the registry owner confirms it.</p>`
      : `<p class="muted">Check a digest to see which steps are complete.</p>`;
  const status = lookup.kind === "found" ? badge("done", "Done")
    : lookup.kind === "not_public" ? badge("unconfirmed", "Unconfirmed")
      : badge("not_checked", "Not checked");
  return `${summary}<ol class="steps">${steps.map((step, index) => `<li class="step">
      <div class="step-head"><span class="step-number" aria-hidden="true">${index + 1}</span><h3>${escapeHtml(step.title)}</h3>${status}</div>
      <p>${escapeHtml(step.detail)}</p>
      <p class="step-route"><code>${escapeHtml(step.route)}</code>${step.scope ? ` · token scope <code>${escapeHtml(step.scope)}</code>` : ""}</p>
    </li>`).join("")}</ol>`;
}

function commands(digest: string): string {
  const shown = digestPattern.test(digest) ? digest : placeholder;
  // Steps 1 and 3 are copied from apps/api/README.md. Steps 4 and 5 follow the same API's route table.
  const blocks = [
    { title: "1. Create a draft", note: "From apps/api/README.md. Use a writer token and replace the manifest placeholder.", command: `curl -X POST ${apiOrigin.origin}/api/v1/versions \\
  -H 'Authorization: Bearer YOUR_TOKEN' \\
  -H 'Idempotency-Key: submit-example-1' \\
  -H 'Content-Type: application/json' \\
  --data-binary '{"manifest": { ... }}'` },
    { title: "3. Submit for review", note: "From apps/api/README.md. Only a draft can move to pending_review.", command: `curl -X POST ${apiOrigin.origin}/api/v1/versions/${shown}/transitions \\
  -H 'Authorization: Bearer YOUR_TOKEN' \\
  -H 'Idempotency-Key: review-example-1' \\
  -H 'If-Match: "${shown}"' \\
  -H 'Content-Type: application/json' \\
  --data '{"to":"pending_review","reason":"Ready for qualification review"}'` },
    { title: "4. Approve as a reviewer", note: "Use a reviewer or admin token from a different user than the publisher. The approval expires within seven days.", command: `curl -X POST ${apiOrigin.origin}/api/v1/approvals \\
  -H 'Authorization: Bearer REVIEWER_TOKEN' \\
  -H 'Idempotency-Key: approve-example-1' \\
  -H 'Content-Type: application/json' \\
  --data '{"actorId":"PUBLISHER_USER_UUID","action":"publish","target":"${shown}","expiresAt":"EXPIRES_AT_ISO_8601"}'` },
    { title: "5. Publish", note: "Use the publisher's token with the approvalId returned in step 4. Publication needs Level 2 or higher.", command: `curl -X POST ${apiOrigin.origin}/api/v1/versions/${shown}/transitions \\
  -H 'Authorization: Bearer PUBLISHER_TOKEN' \\
  -H 'Idempotency-Key: publish-example-1' \\
  -H 'If-Match: "${shown}"' \\
  -H 'Content-Type: application/json' \\
  --data '{"to":"published","reason":"Approved after qualification review","approvalId":"APPROVAL_UUID"}'` },
  ];
  return blocks.map((block) => `<section class="detail-panel command">
      <h3>${escapeHtml(block.title)}</h3><p class="muted">${escapeHtml(block.note)}</p>
      <pre tabindex="0" aria-label="${escapeHtml(block.title)} command"><code>${escapeHtml(block.command)}</code></pre>
    </section>`).join("");
}

function wizardBody(digest: string, lookup: Lookup): string {
  return `<section class="page-heading"><p class="eyebrow">PUBLISH</p><h1>Publish wizard</h1><p>A read-only guide for moving one version from draft to published. This page only reads the public state of a digest. It never writes to the registry, so run the commands below from a terminal with a token for the matching role.</p></section>
    <section class="filter-panel" aria-labelledby="lookup-title"><h2 id="lookup-title">Check a version</h2>
      <form class="lookup-form" action="/publish" method="get" role="search">
        <label>Version digest<input name="digest" value="${escapeHtml(digest)}" placeholder="sha256:…" pattern="sha256:[a-f0-9]{64}" autocomplete="off" spellcheck="false"></label>
        <button class="button" type="submit">Check version</button>
      </form>
    </section>
    <div class="wizard-result">${lookupPanel(lookup)}</div>
    <section class="wizard-steps" aria-labelledby="steps-title"><h2 id="steps-title">Lifecycle</h2>${stepList(lookup)}</section>
    <section class="wizard-commands" aria-labelledby="commands-title"><h2 id="commands-title">Commands</h2><p class="muted">Replace each uppercase placeholder before running the commands in your terminal.</p>${commands(digest)}</section>`;
}

export async function publishPage(url: URL): Promise<Page> {
  const digest = url.searchParams.get("digest")?.trim() ?? "";
  if (!digest) return { status: 200, html: layout("Publish", wizardBody(digest, { kind: "empty" }), "publish") };
  if (!digestPattern.test(digest)) return { status: 422, html: layout("Publish", wizardBody(digest, { kind: "invalid" }), "publish") };
  try {
    const { status, data } = await registryGet<PublicVersion>(`/api/v1/versions/${encodeURIComponent(digest)}`);
    return { status: 200, html: layout("Publish", wizardBody(digest, { kind: "found", version: data, revoked: status === 410 }), "publish") };
  } catch (error) {
    if (error instanceof RegistryError && error.status === 404) {
      return { status: 200, html: layout("Publish", wizardBody(digest, { kind: "not_public" }), "publish") };
    }
    const problem = upstreamProblem(error, "Version");
    return { status: problem.status, html: layout("Publish", wizardBody(digest, { kind: "failed", heading: problem.heading, message: problem.message }), "publish") };
  }
}
