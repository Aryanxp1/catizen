export interface Job {
  id: string;
  org_id: string;
  actor_id: string;
  kind: string;
  input: unknown;
  attempt: number;
  max_attempts: number;
  lease_token: string;
  lease_until: Date;
  worker_id: string;
}

export type NextState = "succeeded" | "failed" | "waiting_approval";

export interface HandlerResult {
  state: NextState;
  outcome: unknown;
}

export type JobHandler = (input: unknown, job: Job) => Promise<HandlerResult>;

export type JobHandlers = Readonly<Record<string, JobHandler>>;
