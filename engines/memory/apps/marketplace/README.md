# Catizen Marketplace

Start the [registry API](../api/README.md), then run `npm run start -w @catizen/marketplace` and open `http://127.0.0.1:4200`.

Set `CATIZEN_API_URL` to use a different registry API. `CATIZEN_MARKETPLACE_PORT` changes the listener port, and `CATIZEN_MARKETPLACE_HOST` changes its bind address (default `127.0.0.1`). Explore lists qualified releases from the registry. A vaccine detail page shows its contract, controls, evidence summaries, and digest.

Set `CATIZEN_MARKETPLACE_API_PUBLIC_URL` when publish commands should point to a different client-facing API origin. The writable Compose override uses the published loopback API port.

| Page | What it shows |
| --- | --- |
| `/repositories` | Registered repositories, snapshots, vaccine subscriptions, and findings |
| `/jobs` | Job status, recorded events, and redacted results |
| `/runs/<run-id>` | Result and evidence digests for a recorded run |
| `/patches` | Search by finding ID and optional patch digest to review a repair's two-pane diff, recorded verification, and approval state |
| `/publish` | Look up a public version and get commands for drafting, review, approval, and publication |

For the organization pages, set `CATIZEN_MARKETPLACE_API_TOKEN` to a token with the `read` scope. The instance serves that organization's data to any visitor who can reach it, so use this configuration on a trusted local listener. Leave the token unset on a public instance. Registry writes use separately scoped credentials through the [API](../api/README.md).

Run the marketplace route tests with `node --test apps/marketplace/test/*.test.ts`.
