# Catizen execution plan

**Revision 1 · Ready for implementation kickoff**

Build the TypeScript MVP described in the technical design across all five capabilities: cross-repository detection, executable vaccines, preemptive protection, bounded evolution, and shared distribution. Prove one full loop early, then reproduce the essential workflow across three real cases. Start with Node.js JavaScript and TypeScript projects that have testable contracts for stale completion, queued cancellation, or same-key deduplication. Use a TypeScript modular monolith, a Next.js marketplace, PostgreSQL with pgvector and full-text search, and local isolated execution. The PDF distinguishes MVP requirements, optional integrations, and future expansion. [Technical design](Catizen_Technical_Design.pdf)

## Milestones and exit checks

The dates below follow the December 2–7 submission schedule in the design. Work advances as prerequisites pass. A missed check stays visible even if independent work continues. Module references use the workstream IDs in the next section.

### 1. Establish the first replay and prove SIE access · Dec 2

- **Toolchain (F1).** Pin the Node version, workspace manager, dependency lockfile, and runner base image. Start with npm workspaces for the TypeScript monorepo. Establish root build, typecheck, and test commands, local configuration, and a clean-install check.
- **Case selection (F2).** Investigate the stale-completion and queued-cancellation leads from the PDF. Investigate independent async memoization history for the third case and consider `p-memoize` as a passing control. Record issue and PR URLs, buggy and fixed SHAs, the independent target and its contract evidence, license, lockfile and runtime details, exact baseline command, expected observation, and a negative control. Confirm the fix from Git history and runnable evidence. Keep the other two histories moving while the first becomes executable.
- **Contracts and SIE (F3, F4).** Validate the versioned manifest and evidence shapes, then verify live extraction, dense embeddings, and reranking against configured local or hosted SIE using public or synthetic inputs. Pin confirmed model IDs and the client interface. Keep model provenance, usage when reported, request IDs, latency, and typed provider errors.
- **Initial runner (F6).** Replay one public source history using a disposable, pinned environment. Execute one applicable behavioral experiment against its pre-fix and post-fix revisions, with the project baseline and matching controls.
- **Exit evidence.** Fresh checkout builds and tests. One historical pair produces a frozen fail/pass trace and valid controls. Three live SIE call records show correctly shaped results. Missing credentials or models leave the live check open while provider-independent work continues.

### 2. Transfer an experiment to an independent repository · Dec 3

- **Ingest (F5).** Normalize an approved GitHub issue/PR or local source manifest into cited evidence records. Use SIE for typed extraction and a frontier adapter for the proposed abstract experiment. Preserve attribution and flag assumptions. Hold candidates with ambiguous history or missing fixed SHAs at their actual qualification level.
- **Index and match (F4, F7, F8).** Index pinned Git-tracked JS/TS, tests, docs, exports, and import edges. Invalidate changed and deleted records, cache embeddings by model and normalized content, and record coverage. Retrieve in both directions with hard filters, dense and lexical retrieval, reciprocal rank fusion, and SIE reranking. Emit evidence-backed YES/NO/UNKNOWN decisions for each prerequisite and exclusion. Evaluate the initial retrieval limits from the design on development cases.
- **Bind and verify (F6, F8).** Synthesize a typed binding plan from repository docs, tests and signatures. Record the operation mapping, observation point, assumptions and source spans. Compile within the generated-artifact namespace and validate paths, imports and types. Run single-operation and ordered controls before using the frozen oracle on the independent target.
- **Exit evidence.** One independent repository receives generated bindings and produces a meaningful held-to-contract run with replay metadata. An incompatible target produces a reasoned non-applicable result and an ambiguous or failed-control target produces an explicit abstention or inconclusive result.

### 3. Verify a repair and run bounded evolution · Dec 4

- **Qualification (F8).** Record evidence levels per immutable version. Distinguish buggy-source reproduction, fixed-source validation, successful transfer and independent review. Capture the exact revision, lockfile, manifest, adapter, runner, seed, controls, event trace, expected versus observed values, and output digests. Repeat deterministic demo failures at least three times.
- **Repair (F6, F9).** Require an applicable confirmed finding on an authorized repository. Freeze the manifest, oracle, controls, adapter and test bundle outside the repair worktree. Review the proposed scope and apply a bounded patch in a disposable worktree. Check changed paths and digests, re-run the identical witness, then run the target suite and available build/typecheck. Preserve failed attempts and return the verified diff with evidence. Optional PR creation uses the approved patch digest, exact base, destination and expiry.
- **Evolution (F9).** Enumerate deterministic schedule variations and recorded seeded inputs within the parent’s mutation declarations. Start with the design limits of 12 candidates and 20 steps per candidate plus a time budget. Deduplicate by schedule and witness signature, minimize distinct reproducible failures, and requalify against the corrected or repaired revision. Record an honest no-discovery result when the search yields no distinct witness.
- **Exit evidence.** Same frozen check fails before and passes after repair, agreed target tests pass, and the diff remains in scope. A bounded evolution run has a replayable trace. Any derivative offered for publication has distinct evidence and its own qualification.

### 4. Close the loop through registry, CLI, MCP, and CI · Dec 5

- **Persistence and control plane (F10, F11).** Build PostgreSQL/pgvector migrations for users and memberships, versions and qualifications, repos and snapshots, jobs and runs, evidence, findings and patches, subscriptions, approvals, and audit history. Use content-addressed artifacts, scoped reads, transactional publication, and a durable leased worker queue. Cover retryable versus terminal failures, cancellation, approval waits, crash recovery, and idempotent side effects. Implement the versioned API from page 27, including redacted events, scoped auth, request idempotency, cursor pagination, and digest ETags. Keep local repositories and runner execution under developer control.
- **Registry (F10, F11).** Support draft, review, publish, supersede, and revoke. Enforce L2+ evidence for approved public discovery. Verify immutable digests and signed change records, surface lineage and qualification scope, and redact or retain evidence according to visibility. Sync with a cursor in a second repository, match locally, and pin approved digests. Demonstrate revocation reaching that repository and invalidating the affected lock.
- **CLI and packaging (F12).** Wire `init`, `import`, `qualify`, `scan`, `vaccinate`, `repair`, `evolve`, `publish`, `sync`, `protect`, `check`, `replay`, `doctor`, help, and version through shared contracts. Implement dry-run and explain where relevant, machine-readable output and stable exit codes. Check namespace and install the packed tarball in a clean directory.
- **Agent and CI (F13, F15).** Expose discovery, inspection, planning, approved runs, evidence, repair proposals, and status through MCP over local stdio. Exercise an actual coding-agent task from discovery to evidence. Check the exact PR revision against approved locked vaccines and its existing tests, with changed-symbol impact, least-privilege workflow permissions, redacted JSON output, and auditable exemptions. Prove 0 for pass, 1 for confirmed violation, 2 for a required inconclusive or denied check, and 3 for invalid configuration or setup. Repository owners enable the required status check where they control branch settings.
- **Exit evidence.** A qualified approved version reaches another repository and is used by CLI/MCP and CI. Tampering, revocation, or stale required evidence produces the corresponding failure. The release demo includes a logged policy denial or explicit abstention.

### 5. Demonstrate three real cases and measure the comparison · Dec 6

- **Evaluation (F2, F16).** Freeze development versus held-out manifests, expected outcomes, case revisions, seeds, controls, tool versions, and limits before comparisons. Run A (frontier-only), B (registry plus lexical retrieval), and C (full SIE path) with the same target, source evidence, test tools, frontier model and attempt/time/token limits. Record the SIE reranking contribution using a declared ablation where needed. Attribute available provider usage and costs directly and record missing usage explicitly.
- **Evidence (F16).** Produce replay scripts, redacted evidence and machine-readable results by case and arm. Report recall@k, confirmed precision, transfer rate, verified repair rate, evolution yield, prevention and false blocks, wall time, calls/tokens, and reported costs. Preserve denominators and include failed and inconclusive runs. Capture cold/warm cache conditions separately.
- **Marketplace and integration (F14, F15).** Connect Explore, Vaccine Detail, Run Console, Repair Review, Publish Wizard and Repository View to the real API. Exercise search/filtering, evidence and logs, repair diff and exact-action approval, publication and local sync status. Check empty, error, unavailable and revoked states as well as populated views. Use Mingle browser status first, then open the local app and verify the affected flows with keyboard and responsive checks.
- **Exit evidence.** Three real case manifests replay from pins, each with source qualification, independent target checks and a scoped, verified repair for a confirmed finding. A passing independent target can establish transfer, and the case still needs a historically faulty target to demonstrate repair. The comparisons have machine-readable results and the browser demonstrates real published and run evidence.

### 6. Verify a clean release and assemble submission evidence · Dec 7

- **Operations (F15).** Bring up marketplace, API, worker and PostgreSQL/pgvector with Compose. Verify health and DB/schema readiness, missing-key behavior, bounded worker and runner resources, metrics, redaction, and backup/restore. Exercise a clean checkout using only documented setup, migration, seed and demo steps. Verify the npm tarball in the same clean procedure.
- **Submission (F16, Codex).** Run all release checks below, preserve the required README opening and exact permission sentence, and attach working setup/demo commands, limitations, attribution and measured evidence. Check public visibility and license. Record the release revision, replay commands, demo sequence, and any incomplete requirement with its evidence and reason. npm publication, optional repair PRs, and hosted rollout have their own destination and credentials.
- **Exit evidence.** An independent reviewer can reproduce the documented run from a clean checkout and trace each release claim to a case, commit, test output, or evidence bundle.

## Workstream ownership and dependencies

Codex owns the integration contracts, shared package entry points, workspace and lockfile changes, task dispatch, independent verification, conflict resolution, and release commits. Each delegated task receives one worktree, a bounded description, exact paths, expected outputs, and acceptance checks. Workers report the commit SHA, test commands/results and known gaps. Any shared interface change goes through Codex before dependent work starts.

| ID | Deliverable | Owned paths | Requires | First eligible wave |
|---|---|---|---|---|
| F1 | Workspace, toolchain, root commands and local config template | Root package manifests, lockfile, TypeScript config, `.env.example`, root ignore rules | — | 1 |
| F2 | Case research, pinned manifests, baseline commands and controls | `fixtures/cases/**` | — | 1 |
| F3 | Shared schema, types, compatibility and digests | `packages/protocol/**` | F1 | 1 |
| F4 | SIE and frontier ports, live smoke, caching and request limits | `packages/inference/**` | F1 and frozen F3 interfaces for integration | 1 |
| F5 | Evidence ingestion and draft generation | `packages/engine/src/ingest/**` | F2–F4 | 2 |
| F6 | Isolated runner, scheduler, controls, policy enforcement and verifier | `packages/runner/**` | F1, F3 and F2 for historical replay | 1 |
| F7 | Repository snapshots, symbol graph and changed-symbol impact | `packages/indexer/**` | F1, F3 | 2 |
| F8 | Matching, binding synthesis and qualification | `packages/engine/src/{match,adapter,qualification}/**` | F3–F7 | 2 |
| F9 | Restricted repair and bounded evolution | `packages/engine/src/{repair,evolution}/**` | F6, F8 | 3 |
| F10 | Database and artifacts, registry rules, lease queue and worker | `infra/db/**`, `apps/worker/**`, `packages/engine/src/registry/**` | F1, F3 | 2 |
| F11 | API, auth, approvals, job events and registry web endpoints | `apps/api/**` | F3, F10 and corresponding engine interfaces for job routes | 3 |
| F12 | CLI entry point, local configuration and npm pack | `packages/cli/**` | F3 and verified engine/registry operations for commands | 4 |
| F13 | MCP and example policy/locked CI workflow | `packages/mcp/**`, `infra/examples/**` | F3, F8, F12 | 4 |
| F14 | Marketplace pages and accessibility checks | `apps/marketplace/**` | F3 and frozen F11 API contracts | 3 |
| F15 | Compose, infrastructure CI, metrics and operational docs | `infra/compose/**`, `.github/workflows/**`, `docs/operations/**` | F1, F6, F10–F11 for stack bring-up | 3 |
| F16 | Benchmark harness, demo, release evidence and README | `fixtures/evaluation/**`, `docs/demo/**`, `README.md` | F2–F15 as required by the specific run | 5 |

Wave numbers express the earliest opportunity to start a clearly scoped part of a workstream. For example, F6 can start after F1 and the runner contract are verified, with historical replay following F2. Split workstreams into disjoint leaves before actual dispatch. Turn brace groups into explicit path sets, record exact dependencies, and reconcile ownership against the per-leaf and integration ledgers under the local unlazy scope. Start newly eligible leaves as their dependencies pass.

### Agent budgets and integration

| Pool | Maximum active | Planned work | Current routing evidence |
|---|---:|---|---|
| Codex Luna 6 | 1 | Protocol, runner, or repair verification review | Mingle lists `gpt-6-luna` |
| Claude Haiku 5.5 | 3 | Historical case research, bounded CLI/API work, fixtures and checks | Mingle exposes a Haiku alias and a dated Haiku 4.5 ID. Verify the requested version before dispatch. |
| OpenCode DeepSeek V4 Flash | 1 | SIE/retrieval or isolated worker work | Mingle lists `opencode/deepseek-v4.1-flash-free`. Verify the requested variant before using the slot. |
| Antigravity Gemini Hydrogen | 1 | Marketplace implementation and browser-oriented review | Mingle lists `gemini-4-hydrogen` |

These ceilings apply across hosts and retries. Track active runs by model and use the lower of the host capacity and these limits. If the requested model cannot be verified, keep that slot idle and advance eligible work with Codex or another verified slot. The root agent maintains the contract and review queue. The execution plan was authored without delegating work.

Before dispatch, create isolated branch worktrees and local acceptance ledgers. Record the branch, source commit, provider/model, task handle, ownership and dependencies. Each worker checks its work and makes small, single-purpose Git commits as observable checkpoints pass. Codex verifies the returned diff, reruns leaf checks, then reruns integration checks against the combined changes. Inspect every new commit message for `Co-authored-by` trailers before integration. Keep provider credentials, transcripts and generated local run artifacts out of Git.

## Contracts to freeze before dependent work

- Use versioned canonical JSON, SHA-256 digests, immutable manifest versions, typed declarative operations, bounded schedules, explicit controls, provenance and optional parent digests. Reject unknown operations and assertions, invalid references and cycles, excess steps, and unsupported versions. Store qualification, run evidence and reviews as separate records.
- Define `SourceEvidence`, `VaccineManifest`, `RepoSnapshot`, `CapabilityIndex`, `MatchCandidate`, `BindingPlan`, `RunSpec`, `RunEvidence`, `PatchProposal`, and typed approvals and errors. Every service that changes state records actor, revision, correlation ID, and reason. Use consistent pass/fail/inconclusive/non-applicable semantics from the verifier through CLI, MCP, jobs and UI.
- Guard the lifecycle in code. A valid draft enters source checking, a qualified version is matched, and a supported match enters adaptation. Passed controls admit a run. Only a confirmed finding admits repair, and only independent verification and explicit approval admit publication. Preserve terminal reasons and invalidate evidence when a relevant input changes.
- Treat public source text and model output as data. Use reviewed, authorized repositories, digest-pinned images, bounded setup, disabled experiment networking, read-only source, isolated scratch, limited resources and redacted output. Keep host credentials and privileged mounts outside the runner. Validate permissions at job creation and again at execution. The verifier, rather than the repair model, owns the oracle and confirmation.
- Lock version digests, adapter/runner versions, dependency inputs and policy in each repository. Bind publish and optional PR approvals to actor, exact artifact, target and expiry. Keep frozen evidence available for replay after revocation, with revocation blocking new use.
- Use Node and Docker already present for kickoff. Verify supported production pins, SIE models and budget, frontier access, target test compatibility, npm namespace, hosted destination and official submission rules as the corresponding milestones approach.

## Release acceptance checklist

Keep an evidence link or command and result beside every gate in the execution ledgers. A passing local unit check does not substitute for the stated integration or live result.

| PDF gate | Required proof | Primary owners |
|---|---|---|
| G1 Protocol | Deterministic digest across key ordering, mutation changes digest, invalid DSL rejected | F3, F6 |
| G2 SIE | Live extract/embed/rerank model IDs and request provenance, ranked candidate trace and measured ablation | F4, F7, F8, F16 |
| G3 Transfer | Independent repository, cited applicability, generated binding, valid controls and frozen experiment output | F2, F6, F8 |
| G4 Repair | Repeatable failing and passing frozen witness, unchanged verifier hashes, passing existing suite and scoped patch | F6, F9 |
| G5 Evolution | Bounded replayable mutation trace with actual outcome, plus separately qualified derivative evidence if found | F9, F16 |
| G6 Prevention | Actual MCP/CLI task, failing and passing required CI status, redacted evidence tied to revisions | F12, F13, F15 |
| G7 Registry | Approved publication, digest/signature verified retrieval, second-repository sync and revocation behavior | F10–F14 |
| G8 Safety | Denied out-of-scope write or frozen-oracle modification, or explicit incompatible-contract abstention, with audit reason | F6, F8, F9, F11 |
| G9 Evaluation | Three pinned real cases, passing and negative controls, comparable runs with raw/redacted evidence as appropriate and measured results | F2, F16 |
| G10 Submission | Public MIT repository, required README opening and verbatim permission line, replay instructions and demo evidence | F15, F16, Codex |

## Kickoff sequence

1. Codex establishes the workspace and publishes the first protocol/runner interfaces within the team.
2. Case research and SIE access verification start in parallel. Capture the first genuine source pair and complete the live smoke test.
3. Replay the first historical regression in isolation and record the proof before widening transfer and repair.
4. Drive one case through transfer, repair, evolution, publication, pull-based sync and CI, then verify the other cases and comparisons against the same contracts. If no distinct derivative qualifies, show that search outcome and exercise publication and sync with a qualified source version.
