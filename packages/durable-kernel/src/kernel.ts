import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { StaleEpochError, TaskStore, type TaskMeta } from "./store.js";
import type { ResolvedTool, ToolRegistry } from "./tools.js";
import type {
  AgentModel, ApprovalNotifier, DeliverResult, EffectRow, InboundEvent, ModelView,
  OutboxRow, ToolCall,
} from "./types.js";

export interface KernelOptions {
  registry: ToolRegistry;
  model: AgentModel;
  notifier?: ApprovalNotifier;
  /** Max automatic re-runs of a `replay:"safe"` tool after crashes. Default 2. */
  restartLimit?: number;
  /** Safety valve for model<->tool loops within one run(). Default 50. */
  maxTurns?: number;
  /** Host mode: refuse APPROVED decisions that carry no Gateway-signed proof. */
  requireProof?: boolean;
  /** Outbox PENDING expiration window in ms. Default 24 hours. */
  outboxTtlMs?: number;
  clock?: () => number;
  newId?: () => string;
}

const INTERRUPTED_MSG =
  "INTERRUPTED: 该工具调用在上次执行中途被中断，外部系统是否已生效未知，且该工具不允许自动重跑。" +
  "请先用只读工具核查外部系统的当前状态，再决定是否重新发起。";

export function taskPath(dataDir: string, domain: string, taskId: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(taskId)) throw new Error(`invalid task id: ${taskId}`);
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(domain)) throw new Error(`invalid domain: ${domain}`);
  return join(dataDir, domain, `${taskId}.sqlite`);
}

export class Kernel {
  readonly store: TaskStore;
  readonly meta: TaskMeta;
  private readonly o: Required<Omit<KernelOptions, "notifier">> & { notifier?: ApprovalNotifier };
  private running: Promise<void> | null = null;

  private constructor(store: TaskStore, opts: KernelOptions) {
    this.store = store;
    this.meta = store.meta();
    this.o = {
      restartLimit: 2,
      maxTurns: 50,
      requireProof: false,
      outboxTtlMs: 24 * 60 * 60_000,
      clock: Date.now,
      newId: randomUUID,
      // explicit `undefined` must not clobber defaults
      ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)),
    } as any;
  }

  /** Create a brand-new task file. Throws if it already exists. */
  static create(
    dataDir: string,
    init: TaskMeta,
    opts: KernelOptions,
  ): Kernel {
    const path = taskPath(dataDir, init.domain, init.taskId);
    if (existsSync(path)) throw new Error(`task already exists: ${init.taskId}`);
    return new Kernel(new TaskStore(path, opts.clock ?? Date.now, init), opts);
  }

  /** Re-load an existing task from disk (this is what "wake" means). */
  static open(dataDir: string, domain: string, taskId: string, opts: KernelOptions): Kernel {
    const path = taskPath(dataDir, domain, taskId);
    if (!existsSync(path)) throw new Error(`task not found: ${taskId}`);
    return new Kernel(new TaskStore(path, opts.clock ?? Date.now), opts);
  }

  close() {
    this.store.close();
  }

  // ------------------------------------------------------------------ inbound

  /**
   * Idempotent event intake. Same requestId => stored result, nothing re-triggered.
   * Does NOT run the model; call run() afterwards (or use handle()).
   */
  deliver(ev: InboundEvent): DeliverResult {
    return this.store.tx(() => {
      const s = this.store;
      const seen = s.getInbox(ev.requestId);
      if (seen) return { ...(seen.result ?? { ok: true }), duplicate: true } as DeliverResult;
      s.insertInbox({ requestId: ev.requestId, source: ev.source, type: ev.type, payload: ev.payload });
      s.audit(ev.source, `event:${ev.type}`, { requestId: ev.requestId });
      const result = this.applyEvent(ev);
      s.setInboxResult(ev.requestId, result);
      return { ...result, duplicate: false } as DeliverResult;
    });
  }

  /** deliver() + run(). */
  async handle(ev: InboundEvent): Promise<DeliverResult> {
    const r = this.deliver(ev);
    if (!r.duplicate && r.ok) await this.run();
    return r;
  }

  private applyEvent(ev: InboundEvent): { ok: boolean; error?: string; [k: string]: unknown } {
    const s = this.store;
    const pl = ev.payload ?? {};
    const status = s.getTask().status;

    if (ev.type === "memory.set") {
      const ns = pl.ns === "business" ? "business" : "memory";
      const version = s.setState(ns, String(pl.key), pl.value, pl.actor ?? ev.source);
      if (ns === "memory") s.append("memory_note", { key: pl.key, value: pl.value, actor: pl.actor ?? ev.source, version });
      s.audit(pl.actor ?? ev.source, "memory.set", { ns, key: pl.key, version });
      return { ok: true, version };
    }

    if (status === "DONE" || status === "FAILED") return { ok: false, error: `TASK_${status}` };

    if (ev.type === "outbox.decision") return this.applyDecision(ev);

    if (ev.type === "console.resume") {
      s.append("system", { event: "resume", actor: pl.actor ?? ev.source, note: pl.note ?? null });
      s.wake();
      return { ok: true };
    }

    if (ev.type === "timer.fired") {
      if (pl.timerId) s.setTimerStatus(String(pl.timerId), "FIRED");
      s.append("user", { source: ev.source, type: ev.type, payload: pl });
      s.wake();
      return { ok: true };
    }

    s.append("user", { source: ev.source, type: ev.type, payload: pl });
    s.wake();
    return { ok: true };
  }

  private applyDecision(ev: InboundEvent) {
    const s = this.store;
    const { outboxId, decision, actor, note, resume, proof } = ev.payload ?? {};
    const ob = s.getOutbox(String(outboxId));
    if (!ob) return { ok: false, error: "OUTBOX_NOT_FOUND" };
    if (ob.status !== "PENDING") return { ok: false, error: `OUTBOX_ALREADY_${ob.status}` };
    if (decision !== "APPROVED" && decision !== "REJECTED") return { ok: false, error: "BAD_DECISION" };
    if (ob.expiresAt != null && this.o.clock() > ob.expiresAt) {
      const resultSeq = s.append("tool_result", { ok: false, error: "OUTBOX_EXPIRED" }, ob.callId);
      s.setOutbox(ob.id, "EXPIRED");
      s.setEffect(ob.callId, "ERROR", resultSeq);
      s.audit(actor ?? ev.source, "outbox.expired", { outboxId: ob.id });
      return { ok: false, error: "OUTBOX_EXPIRED" };
    }

    if (decision === "APPROVED" && this.o.requireProof && !proof) return { ok: false, error: "MISSING_APPROVAL_PROOF" };
    s.setOutbox(ob.id, decision, { by: actor, note, proof });
    s.audit(actor ?? ev.source, `outbox.${decision.toLowerCase()}`, { outboxId: ob.id, note: note ?? null });

    if (decision === "APPROVED") {
      s.wake(); // run() will execute it
      return { ok: true, outboxId: ob.id, status: "APPROVED" };
    }
    const resultSeq = s.append(
      "tool_result",
      { ok: false, error: "REJECTED_BY_HUMAN", note: note ?? null, decidedBy: actor ?? null },
      ob.callId,
    );
    s.setEffect(ob.callId, "REJECTED", resultSeq);
    const stillPending = s.outbox("PENDING").length > 0;
    if (resume !== false && !stillPending) s.wake();
    else if (!stillPending) s.setStatus("SLEEPING", { type: "external", ref: "resume" });
    return { ok: true, outboxId: ob.id, status: "REJECTED" };
  }

  // ---------------------------------------------------------------- execution

  /** Drive the task until it sleeps / finishes. Safe to call repeatedly (crash recovery included). */
  run(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.runLoop().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async runLoop(): Promise<void> {
    const s = this.store;
    if (s.getTask().status !== "RUNNING") return;
    const epoch = s.claim();

    for (let turn = 0; turn < this.o.maxTurns; turn++) {
      // Anything delivered after this point re-marks the task dirty and blocks sleeping.
      s.tx(() => s.clearDirty(), epoch);
      await this.settle(epoch);
      await this.pushUnsent(epoch);

      const pending = s.outbox("PENDING");
      if (pending.length) {
        if (this.trySleep(epoch, { type: "outbox", ref: pending[0]!.id })) return;
        continue; // new event arrived meanwhile
      }
      if (s.getTask().status !== "RUNNING") return;

      const out = await this.o.model.next(this.view());

      const calls = (out.toolCalls ?? []).map((c, i) => ({
        id: c.id ?? `call_${s.latestAssistant()?.seq ?? 0}_${Date.now().toString(36)}_${i}`,
        tool: c.tool,
        args: c.args ?? {},
      }));
      s.tx(() => {
        s.append("assistant", { content: out.content ?? null, toolCalls: calls });
        if (calls.length) return;
        if (out.finish === "done") s.setStatus("DONE");
        else if (out.finish === "failed") s.setStatus("FAILED", null, out.error ?? "model reported failure");
        else if (!s.getTask().dirty) s.setStatus("SLEEPING", out.waitOn ?? { type: "external" });
      }, epoch);
      if (!calls.length && s.getTask().status !== "RUNNING") return;
    }
    s.tx(() => s.setStatus("FAILED", null, `MAX_TURNS exceeded (${this.o.maxTurns})`), epoch);
  }

  private trySleep(epoch: number, waitOn: { type: "outbox" | "timer" | "external"; ref?: string }): boolean {
    return this.store.tx(() => {
      if (this.store.getTask().dirty) return false;
      this.store.setStatus("SLEEPING", waitOn);
      return true;
    }, epoch);
  }

  view(): ModelView {
    const s = this.store;
    return {
      ...this.meta,
      status: s.getTask().status,
      transcript: s.transcript(),
      memory: s.state("memory"),
      business: s.state("business"),
    };
  }

  /** Make sure every call of the latest assistant message is started / recovered / executed. */
  private async settle(epoch: number): Promise<void> {
    const s = this.store;
    const last = s.latestAssistant();
    const calls: Required<ToolCall>[] = last?.payload?.toolCalls ?? [];
    for (const call of calls) {
      const eff = s.getEffect(call.id);
      if (!eff) {
        await this.startCall(call, epoch);
      } else if (eff.state === "INTENT") {
        await this.recover(eff, epoch);
      } else if (eff.state === "PENDING_APPROVAL") {
        const ob = s.outboxByCall(call.id);
        if (ob?.status === "APPROVED") await this.executeApproved(eff, ob, epoch);
      }
    }
  }

  private ctx(eff: EffectRow, attempt: number) {
    const ob = this.store.outboxByCall(eff.callId);
    return {
      taskId: this.meta.taskId, domain: this.meta.domain, callId: eff.callId,
      idempotencyKey: eff.idempotencyKey, attempt,
      setBusiness: (key: string, value: unknown) =>
        this.store.tx(() => {
          this.store.setState("business", key, value, `tool:${eff.tool}`);
          this.store.audit(`tool:${eff.tool}`, "business.set", { key, callId: eff.callId });
        }),
      ...(ob && ob.status !== "PENDING" ? { outboxId: ob.id, approvalProof: ob.decisionProof ?? undefined } : {}),
    };
  }

  private async startCall(call: Required<ToolCall>, epoch: number) {
    const s = this.store;
    const tool = this.o.registry.get(call.tool);
    const idem = `${this.meta.taskId}:${call.id}`;

    if (!tool) {
      s.tx(() => {
        const seq = s.append("tool_intent", { tool: call.tool, args: call.args }, call.id);
        s.insertEffect({
          callId: call.id, tool: call.tool, args: call.args, replay: "unsafe", risk: "write",
          state: "ERROR", attempts: 0, idempotencyKey: idem, intentSeq: seq,
        });
        const r = s.append("tool_result", { ok: false, error: `UNKNOWN_TOOL: ${call.tool}` }, call.id);
        s.setEffect(call.id, "ERROR", r);
      }, epoch);
      return;
    }

    if (tool.risk === "write") {
      // Outbox interceptor: never execute, park for human approval.
      s.tx(() => {
        const outboxId = `ob_${this.o.newId()}`;
        const seq = s.append(
          "tool_intent",
          { tool: tool.name, args: call.args, risk: "write", outboxId, status: "PENDING_APPROVAL" },
          call.id,
        );
        s.insertEffect({
          callId: call.id, tool: tool.name, args: call.args, replay: tool.replay, risk: tool.risk,
          state: "PENDING_APPROVAL", attempts: 0, idempotencyKey: idem, intentSeq: seq,
        });
        s.insertOutbox({ id: outboxId, callId: call.id, summary: this.summarize(tool, call.args), expiresAt: this.o.clock() + this.o.outboxTtlMs });
        s.audit("kernel", "outbox.created", { outboxId, tool: tool.name, callId: call.id });
      }, epoch);
      return;
    }

    // Effect sandwich, step 1: INTENT is durable BEFORE the side effect.
    s.tx(() => {
      const seq = s.append("tool_intent", { tool: tool.name, args: call.args, risk: "read" }, call.id);
      s.insertEffect({
        callId: call.id, tool: tool.name, args: call.args, replay: tool.replay, risk: tool.risk,
        state: "INTENT", attempts: 1, idempotencyKey: idem, intentSeq: seq,
      });
      s.audit("kernel", "effect.intent", { callId: call.id, tool: tool.name });
    }, epoch);
    await this.runEffect(tool, s.getEffect(call.id)!, epoch);
  }

  private summarize(tool: ResolvedTool, args: unknown): string {
    try {
      if (tool.summarize) return tool.summarize(args);
    } catch {
      /* fall through */
    }
    const a = JSON.stringify(args);
    return `${tool.name} ${a.length > 300 ? a.slice(0, 300) + "…" : a}`;
  }

  /** Steps 2+3 of the sandwich: execute, then atomically commit RESULT. */
  private async runEffect(tool: ResolvedTool, eff: EffectRow, epoch: number) {
    const s = this.store;
    let ok = true;
    let value: unknown;
    try {
      value = await tool.execute(eff.args, this.ctx(eff, eff.attempts));
    } catch (e) {
      ok = false;
      value = String((e as Error)?.message ?? e);
    }
    s.tx(() => {
      const seq = s.append("tool_result", ok ? { ok: true, result: value } : { ok: false, error: value }, eff.callId);
      s.setEffect(eff.callId, ok ? "DONE" : "ERROR", seq);
      const ob = s.outboxByCall(eff.callId);
      if (ob) s.setOutbox(ob.id, ok ? "EXECUTED" : "FAILED");
      s.audit("kernel", ok ? "effect.done" : "effect.error", { callId: eff.callId, tool: eff.tool });
    }, epoch);
  }

  private async executeApproved(eff: EffectRow, ob: OutboxRow, epoch: number) {
    const s = this.store;
    const tool = this.o.registry.get(eff.tool)!;
    s.tx(() => {
      s.setEffect(eff.callId, "INTENT", null, true);
      s.setOutbox(ob.id, "EXECUTING");
      s.audit("kernel", "effect.execute_approved", { callId: eff.callId, outboxId: ob.id });
    }, epoch);
    await this.runEffect(tool, s.getEffect(eff.callId)!, epoch);
  }

  /** An effect found in INTENT at run() start means a previous process died mid-flight. */
  private async recover(eff: EffectRow, epoch: number) {
    const s = this.store;
    const tool = this.o.registry.get(eff.tool);
    const canReplay = !!tool && eff.replay === "safe" && eff.attempts - 1 < this.o.restartLimit;
    if (canReplay) {
      s.tx(() => {
        s.setEffect(eff.callId, "INTENT", null, true);
        s.bumpRestart();
        s.audit("kernel", "effect.replay", { callId: eff.callId, attempt: eff.attempts + 1 });
      }, epoch);
      await this.runEffect(tool!, s.getEffect(eff.callId)!, epoch);
      return;
    }
    const reason =
      eff.replay === "safe"
        ? `INTERRUPTED: replay:"safe" 工具已达到 restartLimit(${this.o.restartLimit})，不再自动重跑。请核查现状。`
        : INTERRUPTED_MSG;
    s.tx(() => {
      const seq = s.append(
        "interrupted",
        { status: "INTERRUPTED", tool: eff.tool, attempts: eff.attempts, idempotencyKey: eff.idempotencyKey, message: reason },
        eff.callId,
      );
      s.setEffect(eff.callId, "INTERRUPTED", seq);
      const ob = s.outboxByCall(eff.callId);
      if (ob) s.setOutbox(ob.id, "INTERRUPTED");
      s.bumpRestart();
      s.audit("kernel", "effect.interrupted", { callId: eff.callId, tool: eff.tool, replay: eff.replay });
    }, epoch);
  }

  /** Push approval cards that were never (successfully) sent — also covers crash-after-commit. */
  private async pushUnsent(epoch: number) {
    const n = this.o.notifier;
    if (!n) return;
    for (const ob of this.store.outbox("PENDING")) {
      if (ob.notifiedAt) continue;
      try {
        const r = await n.push(ob, { taskId: this.meta.taskId, domain: this.meta.domain });
        this.store.tx(() => {
          this.store.markNotified(ob.id, (r && r.cardRef) || undefined);
          this.store.audit("kernel", "outbox.notified", { outboxId: ob.id });
        }, epoch);
      } catch (e) {
        if (e instanceof StaleEpochError) throw e;
        this.store.tx(() => this.store.audit("kernel", "outbox.notify_failed", { outboxId: ob.id, error: String(e) }), epoch);
      }
    }
  }

  // ----------------------------------------------------------------- read API

  snapshot() {
    const s = this.store;
    return {
      meta: this.meta,
      task: s.getTask(),
      transcript: s.transcript(),
      effects: s.effects(),
      outbox: s.outbox(),
      memory: s.state("memory"),
      business: s.state("business"),
      memoryHistory: s.stateHistory(),
      timers: s.timers(),
      audit: s.auditLog(),
      auditIntact: s.verifyAudit() === null,
    };
  }
}
