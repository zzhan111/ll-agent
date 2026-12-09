export type TaskStatus = "RUNNING" | "SLEEPING" | "DONE" | "FAILED";
export type ReplayPolicy = "safe" | "unsafe";
export type RiskLevel = "read" | "write";
export type EffectState =
  | "INTENT"
  | "PENDING_APPROVAL"
  | "DONE"
  | "ERROR"
  | "INTERRUPTED"
  | "REJECTED";
export type OutboxStatus =
  | "PENDING"
  | "APPROVED"
  | "REJECTED"
  | "EXECUTING"
  | "EXECUTED"
  | "FAILED"
  | "INTERRUPTED"
  | "EXPIRED";
export type TranscriptKind =
  | "user"
  | "assistant"
  | "tool_intent"
  | "tool_result"
  | "interrupted"
  | "system"
  | "memory_note";

export interface WaitOn {
  type: "outbox" | "timer" | "external";
  ref?: string;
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
  expiresAt: number | null;
  idempotencyKey: string;
  createdAt: number;
}

export interface ToolCall {
  id?: string;
  tool: string;
  args: any;
}

export interface ModelOutput {
  content?: string;
  toolCalls?: ToolCall[];
  /** Only used when there are no toolCalls. Default: sleep waiting for an external event. */
  finish?: "done" | "sleep" | "failed";
  waitOn?: WaitOn;
  error?: string;
}

export interface ModelView {
  taskId: string;
  domain: string;
  template: string;
  status: TaskStatus;
  transcript: TranscriptRow[];
  memory: Record<string, unknown>;
  business: Record<string, unknown>;
}

export interface AgentModel {
  next(view: ModelView): Promise<ModelOutput>;
}

export interface InboundEvent {
  requestId: string;
  source: "webhook" | "dingtalk" | "wecom" | "timer" | "console" | string;
  type: string;
  payload?: any;
}

export interface DeliverResult {
  duplicate: boolean;
  ok: boolean;
  error?: string;
  [k: string]: unknown;
}

export interface ApprovalNotifier {
  /** Must be idempotent per `record.id` (it may be re-sent after a crash). */
  push(record: OutboxRow, ctx: { taskId: string; domain: string }): Promise<{ cardRef?: string } | void>;
}
