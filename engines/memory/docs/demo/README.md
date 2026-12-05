# Replay the Catizen demo

Run from the repository root with Node.js from `.node-version`, npm 12.2.3, Git, Docker with Compose v2.24.4 or later, and OpenSSL. The first build fetches pinned dependencies and images. The p-queue and Qyu sandbox runs disable networking.

## 1. Verify the source and transfer

```sh
npm ci --include=dev --ignore-scripts
npm run verify
mkdir -p .catizen/runs
work=$(mktemp -d)
git clone https://github.com/sindresorhus/p-queue "$work/p-queue"

docker build -f packages/runner/Dockerfile -t catizen-runner:kickoff .
node fixtures/cases/p-queue-241-queued-abort/qualify.ts "$work/p-queue"
npm ci --prefix fixtures/transfer/qyu --ignore-scripts --no-audit --no-fund
docker build --network none --build-arg RUNNER_IMAGE=catizen-runner:kickoff \
  -t catizen-qyu-transfer:bb808810 fixtures/transfer/qyu
node fixtures/cases/p-queue-241-queued-abort/qualification-plan.ts > .catizen/runs/queue-plan.json
npm exec --offline -- catizen qualify fixtures/cases/p-queue-241-queued-abort/vaccine.json \
  --plan .catizen/runs/queue-plan.json > .catizen/runs/queue-qualification.json
```

Qualification reaches Level 3 with three controlled failures on the buggy pin, three passes on the corrected pin, and three passes on Qyu. Review the three `stages` in the JSON. The [transfer record](../../fixtures/transfer/queue-cancellation.md) gives the narrow target contract and its upstream citations.

## 2. Verify repair, evolution and required checks

```sh
node fixtures/cases/p-queue-241-queued-abort/repair/verify-repair.ts "$work/p-queue"
node fixtures/cases/p-queue-241-queued-abort/evolution/evolve.ts > .catizen/runs/queue-evolution.json
node docs/demo/locked-checks.mjs "$work/p-queue" > .catizen/runs/locked-checks.jsonl
```

- The [repair evidence](../../fixtures/cases/p-queue-241-queued-abort/repair/evidence.json) records identical frozen checks before and after a scoped one-file repair, 166 existing tests, type checking, and lint.
- The [evolution evidence](../../fixtures/cases/p-queue-241-queued-abort/evolution/evidence.json) records six schedule mutations and a `NO_DISCOVERY` result. The qualified parent is used for publication.
- The locked CLI demo observes exit codes **1** for the buggy pin, **0** for the fixed pin, **2** for a denied adapter, and **3** for a mismatched image revision. A local MCP client discovers and inspects the vaccine, runs the fixed revision, and reads its evidence. The [GitHub workflow template](../../.github/workflows/catizen-check.yml.example) needs the approved lock and image pipeline on the target repository before it can serve as a required check.

## 3. Publish and inspect the evidence

Use a fresh disposable database and local ports. The demo provisions two distinct actors and a read-only marketplace token. The worker deliberately receives a check beyond its approved roots.

```sh
(
  umask 077
  openssl genpkey -algorithm ed25519 -out "$work/registry-key.pem"
  chmod 0444 "$work/registry-key.pem"
  cat > "$work/writable.env" <<EOF
POSTGRES_PASSWORD=$(openssl rand -hex 32)
CATIZEN_READER_PASSWORD=$(openssl rand -hex 32)
CATIZEN_API_WRITER_PASSWORD=$(openssl rand -hex 32)
CATIZEN_WORKER_PASSWORD=$(openssl rand -hex 32)
CATIZEN_REGISTRY_SIGNING_KEY_FILE=$work/registry-key.pem
CATIZEN_ORG_ID=$(node -e 'console.log(crypto.randomUUID())')
CATIZEN_WORKER_ID=$(node -e 'console.log(crypto.randomUUID())')
CATIZEN_DEMO_WRITER_TOKEN=$(openssl rand -hex 32)
CATIZEN_DEMO_REVIEWER_TOKEN=$(openssl rand -hex 32)
CATIZEN_MARKETPLACE_API_TOKEN=$(openssl rand -hex 32)
EOF
)
demo_compose() {
  docker compose -p catizen-demo -f infra/compose/compose.yaml \
    -f infra/compose/compose.writable.yaml --env-file "$work/writable.env" "$@"
}
demo_compose up -d --build --wait
node docs/demo/registry.mjs "$work/writable.env" .catizen/runs/queue-qualification.json
```

Open `http://127.0.0.1:14220`. The script also prints links to the published vaccine, repository snapshot, run, two-pane repair, and the worker's denial. The script checks that the API refuses publication before qualification, then accepts the reviewed version and distributes it by signed sync to two local Git repositories. Repair approval records permission for the exact patch digest. The demo leaves the upstream repository untouched.

Revoke the demo publication and reload the vaccine detail to see its revoked state. Both local locks report the revoked digest when they sync.

```sh
node docs/demo/registry.mjs "$work/writable.env" .catizen/runs/queue-qualification.json --revoke
demo_compose down --volumes
```

See the [operations guide](../operations/README.md) for Compose configuration, health checks, and backups. The Compose worker handles queue and path policy locally. Checks that launch Docker images run through the host CLI or MCP.

## 4. Verify the packed CLI

```sh
npm run pack:cli
install_dir=$(mktemp -d)
npm install --prefix "$install_dir" --ignore-scripts ./dist/catizen-0.1.0.tgz
"$install_dir/node_modules/.bin/catizen" --version
"$install_dir/node_modules/.bin/catizen" validate fixtures/cases/p-queue-241-queued-abort/vaccine.json --json
```

The tarball, published to npm as the unscoped `catizen` package, includes compiled JavaScript, the packaged workspace modules the CLI needs, and the MCP README. npm installs the declared external dependencies from its registry. Once published, `npm install --prefix "$install_dir" catizen` installs the same package from npm, and `npx catizen --version` runs it without a local install.

## Evidence coverage

| Case | Reproduced | Independent transfer | Repair |
| --- | --- | --- | --- |
| [p-queue queued cancellation](../../fixtures/cases/p-queue-241-queued-abort/README.md) | Three controlled failures before the fix and three passes after it | [Qyu passed three times](../../fixtures/transfer/queue-cancellation.md) | [Verified scoped patch on p-queue](../../fixtures/cases/p-queue-241-queued-abort/repair/README.md) (166/166 upstream tests) |
| [SWR stale page completion](../../fixtures/cases/swr-4355-stale-page/README.md) | Control passed at both pins. Regression failed 3× before and passed 3× after. | [`@tanstack/query-core` passed three times](../../fixtures/transfer/stale-completion.md) | [Verified scoped patch on SWR](../../fixtures/cases/swr-4355-stale-page/repair/README.md) (397/397 non-skipped upstream tests serially under `unshare -rn`) |
| [async-cache-dedupe background refresh](../../fixtures/cases/async-deduplication/README.md) | Three controlled failures before the fix and three passes after it | [`stale-while-revalidate-cache` passed three times](../../fixtures/transfer/async-deduplication.md) | [Verified scoped patch on async-cache-dedupe](../../fixtures/cases/async-deduplication/repair/README.md) (103/103 offline upstream tests) |

The [live SIE retrieval ablation](../../fixtures/evaluation/retrieval/README.md) and [A/B/C comparison](../../fixtures/evaluation/comparison/README.md) cover all four frozen pairs (including held-out Qyu) with isolated per-arm cold/warm caches, and the [600-fix MCP benchmark](../../fixtures/evaluation/fix-memory/README.md) measures synthetic fix-memory retrieval and latency against live SIE. The live [Catizen check workflow](../../.github/workflows/catizen-check.yml) runs the locked `p-queue` check matrix and MCP stdio flow on GitHub Actions; branch-protection enforcement remains a repository-admin setting on GitHub.
