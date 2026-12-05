# catizen@0.3.0 acceptance

20 passed, 2 failed.

| Step | Type | Temp | Time | Exit | Result |
|---|---|---|---:|---:|---|
| install | setup | — | 13732 ms | — | PASS |
| clone and prepare pinned p-memoize | setup | — | 91644 ms | — | PASS |
| version | cli | cold | 1087 ms | 0 | PASS |
| doctor --mcp --json | cli | warm | 1253 ms | 0 | PASS |
| init --mcp --client codex | cli | warm | 1175 ms | 0 | PASS |
| init --ci | cli | warm | 1339 ms | 0 | PASS |
| preflight | cli | warm | 1296 ms | 0 | PASS |
| guard empty lock | cli | warm | 1567 ms | 0 | PASS |
| save_fix | mcp | cold | 41 ms | — | PASS |
| search_fixes | mcp | warm | 34 ms | — | PASS |
| prepare_repair | mcp | warm | 450 ms | — | PASS |
| verify_repair | mcp | warm | 510 ms | — | PASS |
| guard broken | cli | warm | 1823 ms | 1 | PASS |
| guard fixed | cli | warm | 1712 ms | 0 | PASS |
| check_protected_changes | mcp | warm | 18 ms | — | PASS |
| rollback_repair | mcp | warm | 4 ms | — | FAIL |
| retire_fix | mcp | warm | 6 ms | — | PASS |
| discover stale-cache | cli | warm | 2313 ms | 1 | PASS |
| graph --json | cli | warm | 1353 ms | 0 | PASS |
| propagate --enable | cli | warm | 1098 ms | 0 | PASS |
| propagate --json | cli | warm | 1430 ms | 0 | PASS |
| library stats | cli | warm | 1405 ms | 3 | FAIL |

Failure: AssertionError [ERR_ASSERTION]: library stats: Library not found: data/community-fixes.json



3 !== 0
