# Tracing

Spans flow: service → `otel-collector.monitoring:4317` (OTLP gRPC) → Jaeger (traces) and
the `span_metrics` connector (RED metrics → Prometheus). See `docs/platform/metrics.md`.

## Env vars (checked in the v0.10.7 source, not guessed)

Taken from `kustomize/components/google-cloud-operations/kustomization.yaml` at tag
v0.10.7 and confirmed in each service's code:

| Variable | Value here | Read by |
|---|---|---|
| `ENABLE_TRACING` | `"1"` | `src/frontend/main.go`, `src/checkoutservice/main.go`, `src/productcatalogservice/server.go`, `src/currencyservice/server.js`, `src/paymentservice/index.js`, `src/emailservice/email_server.py`, `src/recommendationservice/recommendation_server.py` |
| `COLLECTOR_SERVICE_ADDR` | `otel-collector.monitoring.svc.cluster.local:4317` | same files (OTLP gRPC exporter) |
| `OTEL_SERVICE_NAME` | the service name | Node services read it explicitly; Go/Python via the OTel SDK |

Profiling stays off (`DISABLE_PROFILER=1` / `ENABLE_PROFILER=0`, as in the release):
it needs Google Cloud.

## Services that emit spans (7)

frontend, checkoutservice, productcatalogservice, currencyservice, paymentservice,
emailservice, recommendationservice.

## Services that do not (4)

| Service | Why | How it still shows up |
|---|---|---|
| cartservice (C#) | no OTel code in v0.10.7 | client spans from frontend / checkoutservice, `span_name="hipstershop.CartService/<Method>"` |
| shippingservice (Go) | `initTracing()` is a TODO ("Tracing enabled, but temporarily unavailable") | client spans `hipstershop.ShippingService/*` |
| adservice (Java) | `initTracing()` is a TODO | client spans `hipstershop.AdService/*` from frontend |
| redis-cart | not instrumented | none (cartservice errors surface on its callers) |
| loadgenerator | not instrumented | drives frontend's server spans |

Checked live: Jaeger (`/api/v3/services`) lists exactly the 7 services above (plus
`jaeger` itself).

## The agent's own spans (service `catizen_ops-agent`)

`catizen_common.tracing` writes each run-log line **and** the matching span from one call,
so the run log stays the source of truth and the two can't disagree. Spans follow the
OpenTelemetry GenAI semantic conventions **v0.1.0** (`semantic-conventions-genai`,
released 2026-11-21, status Development; pinned in `SEMCONV_GENAI_VERSION`).

| Step (`record(kind=...)`) | Span name | Key attributes |
|---|---|---|
| root (`incident_trace`) | `invoke_agent catizen_ops` | `gen_ai.operation.name=invoke_agent`, `gen_ai.agent.name=catizen_ops`, `catizen_ops.incident_id`, `catizen_ops.tier`, total tokens and cost, links to the app traces |
| `chat` (Claude) | `chat {model}` | `gen_ai.provider.name=anthropic`, `gen_ai.request.model`, `gen_ai.usage.input_tokens/output_tokens`, `catizen_ops.cost_usd` |
| `sie` | `{operation} {model}` | operation by task, `gen_ai.provider.name=sie`, model, `catizen_ops.latency_ms`, `catizen_ops.cost_usd` |
| `tool` | `execute_tool {tool}` | `gen_ai.tool.name`, `catizen_ops.evidence_id` |
| `gate` | `gate` | `catizen_ops.gate.decision` (`allowed`/`refused`), `catizen_ops.gate.reason_code` |
| `approval`, `apply`, `verify` | `approval wait`, `apply`, `verify wait` | `catizen_ops.<kind>.outcome` |

Every child also has `catizen_ops.run_id`, `catizen_ops.evidence_id`, `catizen_ops.args_digest`,
`catizen_ops.component`, `catizen_ops.ok`; a failed step is status ERROR with `error.type`.
The run-log line gets `extra.trace_id` / `extra.span_id`.

**What never goes into a span:** arguments (only their digest), `result_summary`,
prompts, log text, exception messages, `OTEL_RESOURCE_ATTRIBUTES`. Labels (`outcome`,
`reason_code`, `operation`, tool and model names) must be short machine words; anything
else is written to the run log as given but shows as `_redacted` in the span (listed in
`catizen_ops.redacted_fields`). `catizen_common/tests/test_tracing.py` plants a prompt, a log
line and a fake key and greps every exported span for them.

**Failure behaviour:** tracing never costs a run-log line. Only programming errors raise
`TracingValueError` (unknown kind, a chat/sie step without a model, sie without an
operation, tool without a tool name, gate/approval/apply/verify without an outcome),
before anything is written; an invalid line raises from `append_runlog` as before, with
no span. A dead collector costs at most ~2 s when the block exits; link lookups stop
after 3 s in total. Not thread-safe: one trace per incident, recorded from one thread.

**Links:** the root links to each `incident.json` `trace_pointers[].trace_id`. Jaeger's UI
won't render a trace whose link has no span id, and pointers don't carry one, so the
helper asks Jaeger for the app trace's root span (`$CATIZEN_OPS_JAEGER_URL`). Links it can't
resolve are dropped and counted in `catizen_ops.links_unresolved`.

**Env** (both start with `CATIZEN_OPS_`, so they pass the e2e allowlist):

| Variable | Value | Unset means |
|---|---|---|
| `CATIZEN_OPS_OTLP_ENDPOINT` | `http://127.0.0.1:4318` (`make urls` shows the real port) | no spans; the run log is still written |
| `CATIZEN_OPS_JAEGER_URL` | `http://127.0.0.1:16686` | no links |

**Host access:** NodePort Service `otel-collector-host` (30317 gRPC, 30318 HTTP), published
on 127.0.0.1 by `platform/kind.yaml`. kind fixes port mappings at create time, so a
cluster created before this change needs `make otlp-forward` (foreground, not under the
lock) until it is recreated.

**Check it:** `uv run python -m catizen_common.tracing_demo --link-trace <app trace id>`
sends a synthetic trace with every span kind and prints its id; the live test
`catizen_common/tests/test_tracing_live.py` (`make test-live`) does the same and checks it
in Jaeger.
