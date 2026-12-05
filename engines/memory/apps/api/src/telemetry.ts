import type { IncomingMessage, ServerResponse } from "node:http";

const started = Date.now();
const counts = new Map<string, number>();
const latencySamples = new Map<string, number[]>();
function inc(key: string) { counts.set(key, (counts.get(key) ?? 0) + 1); }
function recordLatency(route: string, durationMs: number) {
  const values = latencySamples.get(route) ?? [];
  values.push(durationMs);
  if (values.length > 2048) values.shift();
  latencySamples.set(route, values);
}
export function normalizeRoute(path: string) {
  const communityRoute = /^\/api\/v1\/community\/(fixes|import)(?:\/.*)?$/.exec(path);
  if (communityRoute) return `/api/v1/community/${communityRoute[1]}`;
  if (/^\/api\/v1\/immunity\/[^/]+$/.test(path)) return "/api/v1/immunity/:repo";
  if (/^\/api\/v1\/exploration\/[^/]+$/.test(path)) return "/api/v1/exploration/:scenario";
  return path.replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "/:id")
    .replace(/\/sha256:[0-9a-f]{64}/gi, "/:digest")
    .replace(/\/api\/v1\/sie\/v1\/(models|encode|score|extract)\/.*$/, "/api/v1/sie/v1/$1/:model")
    .replace(/(\/api\/v1\/tokens\/)[^/]+\/revoke$/, "$1:id/revoke")
    .replace(/(\/api\/v1\/tokens\/)[^/]+$/, "$1:id")
    .replace(/(\/api\/v1\/versions\/).+$/, "$1:digest");
}
export function recordRequest(request: IncomingMessage, response: ServerResponse, durationMs: number, route: string, requestId: string) {
  const method = request.method ?? "GET", status = response.statusCode;
  recordLatency(route, durationMs);
  inc(`http|${method}|${route}|${status}`); inc(`duration|${route}|count`);
  counts.set(`duration|${route}|sum`, (counts.get(`duration|${route}|sum`) ?? 0) + durationMs);
  if (process.env.CATIZEN_QUIET_LOGS !== "1") console.log(JSON.stringify({ ts: new Date().toISOString(), level: status >= 500 ? "error" : "info", service: "catizen-api", requestId, method, route, status, durationMs }));
}
export function authEvent(event: string) { inc(`auth|${event}`); }
export function sieEvent(operation: string, status: number) { inc(`sie|${operation}|${status}`); }
export function sieLatency(operation: string, timing: { authMs: number; upstreamMs: number; cacheHit: boolean }) {
  counts.set(`sie_latency|upstream|${operation}|sum`, (counts.get(`sie_latency|upstream|${operation}|sum`) ?? 0) + timing.upstreamMs);
  inc(`sie_latency|upstream|${operation}|count`);
  counts.set(`sie_latency|auth|${operation}|sum`, (counts.get(`sie_latency|auth|${operation}|sum`) ?? 0) + timing.authMs);
  inc(`sie_latency|auth|${operation}|count`);
  inc(`sie_cache|${operation}|${timing.cacheHit ? "hit" : "miss"}`);
}
export function dbLatency(route: string, durationMs: number) {
  counts.set(`db_latency|${route}|sum`, (counts.get(`db_latency|${route}|sum`) ?? 0) + durationMs);
  inc(`db_latency|${route}|count`);
}
export function metrics() {
  const lines = ["# TYPE catizen_http_requests_total counter", "# TYPE catizen_http_request_duration_ms_sum counter", "# TYPE catizen_http_request_duration_ms_count counter", "# TYPE catizen_sie_proxy_requests_total counter", "# TYPE catizen_sie_proxy_auth_duration_ms_sum counter", "# TYPE catizen_sie_proxy_auth_duration_ms_count counter", "# TYPE catizen_sie_proxy_upstream_duration_ms_sum counter", "# TYPE catizen_sie_proxy_upstream_duration_ms_count counter", "# TYPE catizen_sie_proxy_cache_total counter", "# TYPE catizen_db_duration_ms_sum counter", "# TYPE catizen_db_duration_ms_count counter", "# TYPE catizen_auth_events_total counter", "# TYPE catizen_process_uptime_seconds gauge"];
  for (const [key, value] of counts) {
    const [type, a, b, c] = key.split("|");
    if (type === "http") lines.push(`catizen_http_requests_total{method="${a}",route="${a ? b : ""}",status="${c}"} ${value}`);
    if (type === "duration" && b === "sum") lines.push(`catizen_http_request_duration_ms_sum{route="${a}"} ${value}`);
    if (type === "duration" && b === "count") lines.push(`catizen_http_request_duration_ms_count{route="${a}"} ${value}`);
    if (type === "sie") lines.push(`catizen_sie_proxy_requests_total{operation="${a}",status="${b}"} ${value}`);
    if (type === "sie_latency" && c === "sum") lines.push(`catizen_sie_proxy_${a}_duration_ms_sum{operation="${b}"} ${value}`);
    if (type === "sie_latency" && c === "count") lines.push(`catizen_sie_proxy_${a}_duration_ms_count{operation="${b}"} ${value}`);
    if (type === "sie_cache") lines.push(`catizen_sie_proxy_cache_total{operation="${a}",result="${b}"} ${value}`);
    if (type === "db_latency" && b === "sum") lines.push(`catizen_db_duration_ms_sum{route="${a}"} ${value}`);
    if (type === "db_latency" && b === "count") lines.push(`catizen_db_duration_ms_count{route="${a}"} ${value}`);
    if (type === "auth") lines.push(`catizen_auth_events_total{event="${a}"} ${value}`);
  }
  lines.push("# TYPE catizen_http_request_latency_ms gauge");
  for (const [route, samples] of latencySamples) {
    const sorted = [...samples].sort((a, b) => a - b);
    const percentile = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;
    lines.push(`catizen_http_request_latency_ms{route="${route}",quantile="0.5"} ${percentile(0.5)}`);
    lines.push(`catizen_http_request_latency_ms{route="${route}",quantile="0.95"} ${percentile(0.95)}`);
  }
  lines.push(`catizen_process_uptime_seconds ${(Date.now() - started) / 1000}`);
  return lines.join("\n") + "\n";
}
