import type { ReplayPolicy, RiskLevel } from "./types.js";

export interface ToolContext {
  taskId: string;
  domain: string;
  callId: string;
  /** Pass to the Tool Proxy as `Idempotency-Key`. Stable across retries of the same call. */
  idempotencyKey: string;
  attempt: number;
  /** Set only for approved write calls: forward to the Proxy as X-Approval-* headers. */
  outboxId?: string;
  approvalProof?: string;
  /** Idempotent write into the task's `business` state (e.g. case status). Safe to replay. */
  setBusiness(key: string, value: unknown): void;
}

export interface ToolDef<A = any, R = any> {
  name: string;
  description?: string;
  /** JSON Schema for arguments (forwarded to the LLM by the host). */
  parameters?: Record<string, unknown>;
  /** Default "unsafe": never auto-rerun after a crash. */
  replay?: ReplayPolicy;
  /** Default "write" (fail closed): intercepted by the Outbox and needs human approval. */
  risk?: RiskLevel;
  tags?: string[];
  /** Human-readable one-liner for the approval card. */
  summarize?: (args: A) => string;
  execute(args: A, ctx: ToolContext): Promise<R> | R;
}

export interface ResolvedTool extends ToolDef {
  replay: ReplayPolicy;
  risk: RiskLevel;
  tags: string[];
}

export class ToolRegistry {
  private tools = new Map<string, ResolvedTool>();

  private constructor() {}

  static create(defs: ToolDef[], opts: { forbidTags?: string[] } = {}): ToolRegistry {
    const reg = new ToolRegistry();
    const forbid = new Set(opts.forbidTags ?? []);
    for (const d of defs) {
      if (reg.tools.has(d.name)) throw new Error(`duplicate tool: ${d.name}`);
      const t: ResolvedTool = {
        ...d,
        replay: d.replay ?? "unsafe",
        risk: d.risk ?? "write",
        tags: d.tags ?? [],
      };
      if (t.replay === "safe" && t.risk === "write") {
        throw new Error(`tool ${t.name}: replay "safe" is incompatible with risk "write"`);
      }
      const bad = t.tags.find((x) => forbid.has(x));
      if (bad) throw new Error(`tool ${t.name}: tag "${bad}" is forbidden in this domain`);
      reg.tools.set(t.name, t);
    }
    return reg;
  }

  get(name: string): ResolvedTool | undefined {
    return this.tools.get(name);
  }
  list(): ResolvedTool[] {
    return [...this.tools.values()];
  }
}
