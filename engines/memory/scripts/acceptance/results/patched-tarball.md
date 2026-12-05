# local tarball acceptance

22 passed, 0 failed; 88258 ms total.

| Step | Type | Temp | Time | Exit | Result |
|---|---|---|---:|---:|---|
| install | setup | — | 3937 ms | — | PASS |
| clone and prepare pinned p-memoize | setup | — | 69879 ms | — | PASS |
| version | cli | cold | 96 ms | 0 | PASS |
| doctor --mcp --json | cli | warm | 1190 ms | 0 | PASS |
| init --mcp --client codex | cli | warm | 940 ms | 0 | PASS |
| init --ci | cli | warm | 1285 ms | 0 | PASS |
| preflight | cli | warm | 687 ms | 0 | PASS |
| guard empty lock | cli | warm | 66 ms | 0 | PASS |
| save_fix | mcp | cold | 186 ms | — | PASS |
| search_fixes | mcp | warm | 23 ms | — | PASS |
| prepare_repair | mcp | warm | 1060 ms | — | PASS |
| verify_repair | mcp | warm | 431 ms | — | PASS |
| guard broken | cli | warm | 1074 ms | 1 | PASS |
| guard fixed | cli | warm | 1575 ms | 0 | PASS |
| check_protected_changes | mcp | warm | 27 ms | — | PASS |
| rollback_repair | mcp | warm | 5 ms | — | PASS |
| retire_fix | mcp | warm | 8 ms | — | PASS |
| discover stale-cache | cli | warm | 1772 ms | 1 | PASS |
| graph --json | cli | warm | 1273 ms | 0 | PASS |
| propagate --enable | cli | warm | 974 ms | 0 | PASS |
| propagate --json | cli | warm | 1101 ms | 0 | PASS |
| library stats | cli | warm | 325 ms | 0 | PASS |
