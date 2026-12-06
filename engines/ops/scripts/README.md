# scripts/ (owner: Aryan)

Shell helpers shared by every session. `with-cluster-lock <command...>` runs a command under the exclusive cluster lock (`/tmp/catizen_ops-cluster.lock`, waits up to 30 minutes, refuses with exit code 2 unless the kube context is `kind-catizen`). `cluster-context-check` performs the context check alone and is what `catizen_common.cluster.assert_kind_context()` calls. Scripts here must be idempotent and must never touch a kube context other than `kind-catizen`.
