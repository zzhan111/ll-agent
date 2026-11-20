// Shapes mirrored from packages/durable-kernel (Kernel.snapshot()) and docs/CONTRACT.md.
// The console never imports the kernel package; keep these in sync by hand.

export type Domain = "tech" | "finance" | (string & {});
export type TaskStatus = "RUNNING" | "SLEEPING" | "DONE" | "FAILED";
export type ReplayPolicy = "safe" | "unsafe";
export type RiskLevel = "read" | "write";
export type EffectState = "INTENT" | "PENDING_APPROVAL" | "DONE" | "ERROR" | "INTERRUPTED" | "REJECTED";
export type OutboxStatus = "PENDING" | "APPROVED" | "REJECTED" | "EXECUTING" | "EXECUTED" | "FAILED" | "INTERRUPTED";
export type TranscriptKind = "user" | "assistant" | "tool_intent" | "tool_result" | "interrupted" | "system" | "memory_note";

export interface WaitOn {
  type: "outbox" | "timer" | "external";
  ref?: string;
}

export interface TaskSummary {
  taskId: string;
  domain: Domain;
  template: string;
  title?: string | null;
  status: TaskStatus;
  waitOn: WaitOn | null;
  pendingApprovals: number;
  epoch: number;
  restartCount: number;
  updatedAt: number;
  createdAt: number;
}

export interface ClockInfo {
  now: number;
  offsetMs: number;
  realNow?: number;
}

export interface Overview {
  tasks: TaskSummary[];
  approvals: { pending: number };
  clock: ClockInfo;
}

export interface TaskRow {
  status: TaskStatus;
  waitOn: WaitOn | null;
  epoch: number;
  restartCount: number;
  dirty: boolean;
  lastError: string | null;
  updatedAt: number;
}

export interface TranscriptRow {
  seq: number;
  kind: TranscriptKind;
  callId: string | null;
  payload: any;
  createdAt: number;
}

export interface EffectRow {
  callId: string;
  tool: string;
  args: any;
  replay: ReplayPolicy;
  risk: RiskLevel;
  state: EffectState;
  attempts: number;
  idempotencyKey: string;
  intentSeq: number;
  resultSeq: number | null;
  updatedAt: number;
}

export interface OutboxRow {
  id: string;
  callId: string;
  tool: string;
  args: any;
  summary: string;
  status: OutboxStatus;
  cardRef: string | null;
  notifiedAt: number | null;
  decidedBy: string | null;
  decisionNote: string | null;
  decisionProof: string | null;
  decidedAt: number | null;
  idempotencyKey: string;
  createdAt: number;
}

/** Raw `app_state_history` row (snake_case; values are JSON text). */
export interface StateHistoryRow {
  id: number;
  ns: "memory" | "business";
  key: string;
  old_value: string | null;
  new_value: string;
  actor: string | null;
  at: number;
}

/** Raw kernel-side `timers` mirror row. */
export interface KernelTimerRow {
  timer_id: string;
  fire_at: number;
  status: "ARMED" | "FIRED" | "CANCELLED";
  payload: string | null;
}

export interface AuditRow {
  seq: number;
  actor: string;
  action: string;
  detail: any;
  prev_hash: string;
  hash: string;
  at: number;
}

export interface Snapshot {
  meta: { taskId: string; domain: Domain; template: string };
  task: TaskRow;
  transcript: TranscriptRow[];
  effects: EffectRow[];
  outbox: OutboxRow[];
  memory: Record<string, unknown>;
  business: Record<string, unknown>;
  memoryHistory: StateHistoryRow[];
  timers: KernelTimerRow[];
  audit: AuditRow[];
  auditIntact: boolean;
}

export interface Approval {
  outboxId: string;
  domain: Domain;
  taskId: string;
  tool: string;
  args: any;
  summary: string;
  status: "PENDING" | "APPROVED" | "REJECTED" | (string & {});
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: number;
  decidedAt: number | null;
  card?: any;
}

/** `/api/im-messages` row. CONTRACT.md does not pin the shape; every field but `id` is optional. */
export interface ImMessage {
  id: string | number;
  channel?: string;
  kind?: "card" | "text" | (string & {});
  conversationId?: string;
  to?: string;
  title?: string;
  text?: string;
  outboxId?: string;
  domain?: string;
  taskId?: string;
  createdAt?: number;
}

/** timer-service `TimerRow` (camelCase) as proxied by `GET /api/timers`. */
export interface ServiceTimer {
  timerId: string;
  taskId: string;
  domain: string;
  fireAt: number;
  status: "ARMED" | "FIRED" | "CANCELLED";
  attempts?: number;
  payload?: unknown;
  createdAt?: number;
  firedAt?: number | null;
}

export interface TimersResponse {
  clock?: ClockInfo;
  timers: ServiceTimer[];
}

export interface WorldEffect {
  id: number;
  idem_key: string;
  system: string;
  kind: string;
  payload: any;
  created_at: number;
}

export interface WorldCall {
  id: number;
  at: number;
  caller: string | null;
  tool: string | null;
  task_id: string | null;
  outcome: string;
  detail: string | null;
}

export interface World {
  domain: string;
  effects: WorldEffect[];
  calls: WorldCall[];
}

export interface TaskRef {
  domain: Domain;
  taskId: string;
}
