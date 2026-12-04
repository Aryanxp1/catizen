import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { detectFamilies } from "@catizen/engine/preemptive";
import type { ImmunityLockV2 } from "@catizen/engine/immunity-memory";
import { buildFailureFingerprint } from "./fix-applicability.ts";
import type { SavedFix } from "./fix-store.ts";

/**
 * NET-05: immunity graph linking failure families, mechanisms, environments, fixes, repository
 * protections, discoveries and evidence. Built locally from the synced library (organization +
 * community fixes), this repository's immunity lock and its confirmed discoveries.
 */

export type GraphNodeKind = "family" | "mechanism" | "language" | "framework" | "dependency" | "fix" | "protection" | "discovery" | "repository";
export type GraphNode = { id: string; kind: GraphNodeKind; label: string; weight: number; data?: Record<string, unknown> };
export type GraphEdge = { from: string; to: string; kind: string; weight: number };
export type ImmunityGraph = { nodes: GraphNode[]; edges: GraphEdge[] };

/**
 * One canonical failure-family vocabulary across the mechanism classifier, preemptive behavior cues and
 * discovery operators, so fixes, protections and discoveries about the same behavior meet in one node.
 */
const CANONICAL: Record<string, string> = {
  "async-concurrency": "concurrency", concurrency: "concurrency", "stale-state": "caching", caching: "caching",
  abort: "cancellation", cancellation: "cancellation", retry: "retry", "db-transaction": "transaction", transaction: "transaction",
  "connection-pool": "resource-lifecycle", "resource-lifecycle": "resource-lifecycle", "listeners-timers": "resource-lifecycle",
  "auth-session": "auth-session", "cookie-auth": "auth-session", "serialization-parsing": "serialization-parsing",
  "build-config": "build-config", "esm-env": "build-config", timezone: "time", "state-transition": "state-transition",
};
export const canonicalFamily = (family: string) => CANONICAL[family] ?? family;

export function fixFamilies(text: string, mechanismFamily?: string) {
  const families = new Set<string>();
  if (mechanismFamily) families.add(canonicalFamily(mechanismFamily));
  for (const family of detectFamilies(text)) families.add(canonicalFamily(family));
  return families.size ? [...families] : ["general"];
}

type DiscoveryRecord = { signature: string; violation: string; families?: string[]; derivative?: { title?: string; evidenceLevel?: string; publishable?: boolean } };

export function readDiscoveries(repo: string): DiscoveryRecord[] {
  const directory = join(resolve(repo), ".catizen", "discoveries");
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter(name => name.endsWith(".json")).flatMap(name => {
    try {
      const record = JSON.parse(readFileSync(join(directory, name), "utf8")) as DiscoveryRecord;
      return typeof record.signature === "string" ? [record] : [];
    } catch {
      return [];
    }
  });
}

export function buildImmunityGraph(input: { fixes: readonly SavedFix[]; lock?: ImmunityLockV2; discoveries?: readonly DiscoveryRecord[]; repoLabel?: string }): ImmunityGraph {
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const node = (id: string, kind: GraphNodeKind, label: string, data?: Record<string, unknown>) => {
    const existing = nodes.get(id);
    if (existing) { existing.weight++; return id; }
    nodes.set(id, { id, kind, label, weight: 1, ...(data ? { data } : {}) });
    return id;
  };
  const edge = (from: string, to: string, kind: string, weight = 1) => {
    const key = `${from}|${kind}|${to}`;
    const existing = edges.get(key);
    if (existing) existing.weight += weight;
    else edges.set(key, { from, to, kind, weight });
  };

  const familyOfFix = new Map<string, string>();
  for (const fix of input.fixes) {
    if (fix.retiredReason) continue;
    const fingerprint = buildFailureFingerprint({
      symptom: fix.symptom, context: fix.context, resolution: fix.resolution, ...(fix.rootCause ? { rootCause: fix.rootCause } : {}),
    });
    const helped = fix.helpedCount ?? 0;
    const failed = fix.failedCount ?? 0;
    const rejected = Object.values(fix.transferRejections ?? {}).reduce((sum, count) => sum + count, 0);
    const fixNode = node(`fix:${fix.id}`, "fix", fix.title, { helped, failed, rejectedTransfers: rejected });
    const families = fixFamilies([fix.title, fix.symptom, fix.context, fix.rootCause ?? ""].join("\n"), fingerprint.family);
    familyOfFix.set(fix.id, families[0]!);
    const primary = node(`family:${families[0]}`, "family", families[0]!);
    if (fingerprint.mechanism) {
      const mechanismNode = node(`mechanism:${fingerprint.mechanism}`, "mechanism", fingerprint.mechanism);
      edge(fixNode, mechanismNode, "exhibits");
      edge(mechanismNode, primary, "belongs_to");
    }
    for (const family of families) edge(fixNode, node(`family:${family}`, "family", family), "belongs_to");
    const familyNode = primary;
    // NET-04: a rejected transfer says where the fix did not apply; it stays attached to the same canonical family.
    if (rejected) for (const family of families) edge(fixNode, node(`family:${family}`, "family", family), "transfer_rejected", rejected);
    if (fingerprint.language) edge(fixNode, node(`language:${fingerprint.language}`, "language", fingerprint.language), "observed_in");
    for (const framework of fingerprint.frameworks) edge(fixNode, node(`framework:${framework}`, "framework", framework), "observed_in");
    for (const dependency of fingerprint.dependencies) edge(fixNode, node(`dependency:${dependency}`, "dependency", dependency), "depends_on");
    // Outcome evidence weights the fix → family link: verified reuse strengthens it, failures weaken it.
    edge(fixNode, familyNode, "evidence", 1 + helped - failed);
  }

  const repository = input.repoLabel ? node(`repository:${input.repoLabel}`, "repository", input.repoLabel) : undefined;
  for (const entry of input.lock?.vaccines ?? []) {
    const protection = node(`protection:${entry.digest}`, "protection", entry.title ?? entry.digest.slice(0, 19), {
      state: entry.state, verifiedAt: entry.cachedEvidence?.verifiedAt ?? null, watchPaths: entry.watchPaths,
    });
    if (repository) edge(repository, protection, "protected_by");
    if (entry.fixId && nodes.has(`fix:${entry.fixId}`)) edge(`fix:${entry.fixId}`, protection, "verified_as", entry.state === "protected" ? 2 : 1);
    const raw = entry.family ?? (entry.fixId ? familyOfFix.get(entry.fixId) : undefined);
    const family = raw ? canonicalFamily(raw) : undefined;
    if (family) edge(protection, node(`family:${family}`, "family", family), "guards");
  }
  for (const discovery of input.discoveries ?? []) {
    const id = node(`discovery:${discovery.signature}`, "discovery", discovery.derivative?.title ?? discovery.violation.slice(0, 120), {
      evidenceLevel: discovery.derivative?.evidenceLevel ?? "reproduced", publishable: discovery.derivative?.publishable ?? false,
    });
    if (repository) edge(repository, id, "discovered");
    for (const family of new Set((discovery.families ?? []).map(canonicalFamily))) edge(id, node(`family:${family}`, "family", family), "variant_of");
  }
  return { nodes: [...nodes.values()], edges: [...edges.values()] };
}

/** Family-level summary: known fixes, verified reuse, local protections, discoveries and gaps. */
export function summarizeFamilies(graph: ImmunityGraph) {
  const families = graph.nodes.filter(item => item.kind === "family");
  const incoming = (id: string, kind: string) => graph.edges.filter(item => item.to === id && item.kind === kind);
  return families.map(family => {
    const mechanisms = incoming(family.id, "belongs_to").map(item => item.from).filter(id => id.startsWith("mechanism:"));
    const fixes = new Set([
      ...incoming(family.id, "belongs_to").map(item => item.from).filter(id => id.startsWith("fix:")),
      ...mechanisms.flatMap(id => incoming(id, "exhibits").map(item => item.from)),
    ]);
    const verified = [...fixes].reduce((sum, id) => sum + Number((graph.nodes.find(item => item.id === id)?.data?.helped as number | undefined) ?? 0), 0);
    const protections = incoming(family.id, "guards").length;
    const discoveries = incoming(family.id, "variant_of").length;
    const rejectedTransfers = incoming(family.id, "transfer_rejected").reduce((sum, item) => sum + item.weight, 0);
    return {
      family: family.label, fixes: fixes.size, mechanisms: mechanisms.length, verifiedReuse: verified, protections, discoveries, rejectedTransfers,
      gap: discoveries > protections ? "unprotected discoveries" : fixes.size > 0 && protections === 0 ? "no local protection" : null,
    };
  }).sort((a, b) => b.fixes - a.fixes || a.family.localeCompare(b.family));
}

/** Breadth-limited neighborhood around a node, for focused agent queries. */
export function neighborhood(graph: ImmunityGraph, start: string, depth = 1, limit = 60): ImmunityGraph {
  const keep = new Set([start]);
  let frontier = [start];
  for (let level = 0; level < depth; level++) {
    const next: string[] = [];
    for (const item of graph.edges) {
      for (const [from, to] of [[item.from, item.to], [item.to, item.from]] as const) {
        if (frontier.includes(from) && !keep.has(to) && keep.size < limit) { keep.add(to); next.push(to); }
      }
    }
    frontier = next;
  }
  return { nodes: graph.nodes.filter(item => keep.has(item.id)), edges: graph.edges.filter(item => keep.has(item.from) && keep.has(item.to)) };
}

export function toDot(graph: ImmunityGraph) {
  const quote = (value: string) => JSON.stringify(value);
  const shapes: Record<GraphNodeKind, string> = { family: "doubleoctagon", mechanism: "octagon", language: "note", framework: "note", dependency: "component", fix: "box", protection: "shield", discovery: "star", repository: "folder" };
  return [
    "digraph immunity {", "  rankdir=LR;",
    ...graph.nodes.map(item => `  ${quote(item.id)} [label=${quote(item.label.slice(0, 60))}, shape=${shapes[item.kind] === "shield" ? "house" : shapes[item.kind]}];`),
    ...graph.edges.map(item => `  ${quote(item.from)} -> ${quote(item.to)} [label=${quote(item.kind)}];`),
    "}",
  ].join("\n");
}
