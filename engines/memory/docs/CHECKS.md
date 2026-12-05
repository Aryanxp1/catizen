# Required local regression checks

`catizen check` accepts an approved lock and a local Git repository. Only use a lock from a trusted policy checkout or a separately approved local file. Each sandbox image must be present locally and carry the `org.catizen.source.revision` label for the exact target commit.

Entries have a manifest digest, a reviewed adapter path and digest, an image ID, applicability evidence, a required flag, and a list of watched paths. Put a local manifest path in `manifest` or configure a signed `registry` on the lock. Artifact paths are relative to the lock file. Registry artifacts are fetched after verifying the signed change feed with the configured Ed25519 public key.

```json
{
  "schema_version": 1,
  "vaccines": [
    {
      "digest": "sha256:<approved manifest hash>",
      "manifest": "vaccine.json",
      "imageId": "sha256:<approved local image ID>",
      "adapter": { "path": "adapter.mjs", "digest": "sha256:<reviewed adapter hash>" },
      "required": true,
      "watchPaths": ["source/index.ts"],
      "evidence": ["https://github.com/sindresorhus/p-queue/issues/241"]
    }
  ]
}
```

```sh
npm exec --offline -- catizen check --lock /path/to/trusted/catizen.lock.json \
  --repo /path/to/repo --revision <commit> --changed --base <base-commit> --json
```

Changed mode uses the base and target import graphs to include dependents of changed and deleted files. An empty `watchPaths` array selects the check for every change. The JSON response includes the target and base revisions, the approval status and evidence digest for each selected check, and the aggregate exit code. Set `required` to `false` for an advisory check.

| Exit code | Meaning |
| --- | --- |
| 0 | Required selected checks passed or had no affected paths |
| 1 | A required check confirmed a behavioral violation |
| 2 | A required check was denied or inconclusive |
| 3 | A lock, repository revision, or runner setup was invalid |

In CI, build or load the reviewed image for the exact change, source the lock from a trusted checkout, run the command above, and run the target's existing suite. Keep fork jobs free of credentials. A repository owner configures any required status check in GitHub.
