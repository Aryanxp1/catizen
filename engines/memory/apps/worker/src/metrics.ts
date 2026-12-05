export interface Counters {
  claimed: number;
  succeeded: number;
  failed: number;
  retried: number;
  lostLease: number;
}

export class Metrics {
  readonly counters: Counters = { claimed: 0, succeeded: 0, failed: 0, retried: 0, lostLease: 0 };

  claim(): void {
    this.counters.claimed += 1;
  }

  succeed(): void {
    this.counters.succeeded += 1;
  }

  fail(): void {
    this.counters.failed += 1;
  }

  retry(): void {
    this.counters.retried += 1;
  }

  loseLease(): void {
    this.counters.lostLease += 1;
  }

  render(): string {
    const { claimed, succeeded, failed, retried, lostLease } = this.counters;
    return [
      `claimed ${claimed}`,
      `succeeded ${succeeded}`,
      `failed ${failed}`,
      `retried ${retried}`,
      `lost_lease ${lostLease}`,
      "",
    ].join("\n");
  }
}
