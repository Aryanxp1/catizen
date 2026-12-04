export type FixRouterState = { probability: number; lookupMs: number; agentMs: number; reuseMs: number; missMs: number; sampleCount: number };
export type FixRouterOptions = Partial<FixRouterState> & { matchProbability?: number; alpha?: number };

export class FixRouter {
  private probability: number;
  private lookupMs: number;
  private agentMs: number;
  private reuseMs: number;
  private missMs: number;
  private readonly alpha: number;
  private sampleCount: number;

  constructor(options: FixRouterOptions = {}) {
    this.probability = options.probability ?? options.matchProbability ?? 0.15;
    this.lookupMs = options.lookupMs ?? 400;
    this.agentMs = options.agentMs ?? 120_000;
    this.reuseMs = options.reuseMs ?? 20_000;
    this.missMs = options.missMs ?? 0;
    this.alpha = options.alpha ?? 0.2;
    this.sampleCount = options.sampleCount ?? 0;
  }

  benefit() {
    return this.probability * (this.agentMs - this.reuseMs) - this.lookupMs - (1 - this.probability) * this.missMs;
  }

  shouldSearchRemote(query: string) {
    return process.env.CATIZEN_ROUTING === "off" || (query.trim().length >= 12 && this.benefit() >= 0);
  }

  recordLookup(latencyMs: number, matched: boolean) {
    this.lookupMs = this.lookupMs * (1 - this.alpha) + latencyMs * this.alpha;
    this.probability = this.probability * (1 - this.alpha) + Number(matched) * this.alpha;
    this.sampleCount += 1;
  }

  recordAgentDuration(durationMs: number, helped: boolean) {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    if (helped) this.reuseMs = this.reuseMs * (1 - this.alpha) + durationMs * this.alpha;
    else this.agentMs = this.agentMs * (1 - this.alpha) + durationMs * this.alpha;
  }

  recordMissDuration(durationMs: number) {
    if (Number.isFinite(durationMs) && durationMs >= 0) this.missMs = this.missMs * (1 - this.alpha) + durationMs * this.alpha;
  }

  state(): FixRouterState {
    return { probability: this.probability, lookupMs: this.lookupMs, agentMs: this.agentMs, reuseMs: this.reuseMs, missMs: this.missMs, sampleCount: this.sampleCount };
  }
}
