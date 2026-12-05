import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SCHEMA_SQL, SCHEMA_VERSION } from "./schema.js";
import type {
  EffectRow, EffectState, OutboxRow, OutboxStatus, ReplayPolicy, RiskLevel,
  TaskRow, TaskStatus, TranscriptKind, TranscriptRow, WaitOn,
} from "./types.js";

export class StaleEpochError extends Error {
  constructor() {
    super("stale epoch: another runner has claimed this task");
    this.name = "StaleEpochError";
  }
}

const j = (v: unknown) => JSON.stringify(v ?? null);
const p = (s: string | null) => (s == null ? null : JSON.parse(s));
const GENESIS = "0".repeat(64);

export interface TaskMeta {
  taskId: string;
  domain: string;
  template: string;
}

export class TaskStore {
  readonly db: Database.Database;

  constructor(readonly path: string, readonly clock: () => number = Date.now, init?: TaskMeta) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(SCHEMA_SQL);
    const cols = this.db.prepare("PRAGMA table_info(outbox_records)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "expires_at")) {
      this.db.exec("ALTER TABLE outbox_records ADD COLUMN expires_at INTEGER");
    }
    if (init) {
      const ins = this.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)");
      this.tx(() => {
        ins.run("task_id", init.taskId);
        ins.run("domain", init.domain);
        ins.run("template", init.template);
        ins.run("schema_version", String(SCHEMA_VERSION));
        ins.run("created_at", String(this.clock()));
        this.db
          .prepare("INSERT OR IGNORE INTO task(id,status,epoch,updated_at) VALUES (1,'SLEEPING',0,?)")
          .run(this.clock());
      });
    }
  }

  close() {
    this.db.close();
  }

  /** Run `fn` in one IMMEDIATE transaction. If `epoch` is given, abort unless it is still current. */
  tx<T>(fn: () => T, epoch?: number): T {
    const wrapped = this.db.transaction(() => {
      if (epoch !== undefined) {
        const cur = (this.db.prepare("SELECT epoch FROM task WHERE id=1").get() as any)?.epoch;
        if (cur !== epoch) throw new StaleEpochError();
      }
      return fn();
    });
    return wrapped.immediate();
  }

  meta(): TaskMeta {
    const rows = this.db.prepare("SELECT key,value FROM meta").all() as any[];
    const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    return { taskId: m.task_id, domain: m.domain, template: m.template };
  }

  // ---- task ----
  getTask(): TaskRow {
    const r = this.db.prepare("SELECT * FROM task WHERE id=1").get() as any;
    return {
      status: r.status, waitOn: p(r.wait_on), epoch: r.epoch, restartCount: r.restart_count,
      dirty: !!r.dirty, lastError: r.last_error, updatedAt: r.updated_at,
    };
  }
  setStatus(status: TaskStatus, waitOn: WaitOn | null = null, lastError: string | null = null) {
    this.db
      .prepare("UPDATE task SET status=?, wait_on=?, last_error=COALESCE(?,last_error), updated_at=? WHERE id=1")
      .run(status, waitOn ? j(waitOn) : null, lastError, this.clock());
  }
  /** New event arrived: mark dirty and (if sleeping) go back to RUNNING. */
  wake() {
    this.db
      .prepare(
        `UPDATE task SET dirty=1, updated_at=?,
           status=CASE WHEN status='SLEEPING' THEN 'RUNNING' ELSE status END,
           wait_on=CASE WHEN status='SLEEPING' THEN NULL ELSE wait_on END WHERE id=1`,
      )
      .run(this.clock());
  }
  clearDirty() {
    this.db.prepare("UPDATE task SET dirty=0 WHERE id=1").run();
  }
  claim(): number {
    return this.tx(() => {
      this.db.prepare("UPDATE task SET epoch=epoch+1, updated_at=? WHERE id=1").run(this.clock());
      return (this.db.prepare("SELECT epoch FROM task WHERE id=1").get() as any).epoch as number;
    });
  }
  bumpRestart() {
    this.db.prepare("UPDATE task SET restart_count=restart_count+1 WHERE id=1").run();
  }

  // ---- transcript ----
  append(kind: TranscriptKind, payload: unknown, callId: string | null = null): number {
    const r = this.db
      .prepare("INSERT INTO transcript(kind,call_id,payload,created_at) VALUES (?,?,?,?)")
      .run(kind, callId, j(payload), this.clock());
    return Number(r.lastInsertRowid);
  }
  transcript(): TranscriptRow[] {
    return (this.db.prepare("SELECT * FROM transcript ORDER BY seq").all() as any[]).map((r) => ({
      seq: r.seq, kind: r.kind, callId: r.call_id, payload: p(r.payload), createdAt: r.created_at,
    }));
  }
  latestAssistant(): TranscriptRow | undefined {
    const r = this.db.prepare("SELECT * FROM transcript WHERE kind='assistant' ORDER BY seq DESC LIMIT 1").get() as any;
    return r && { seq: r.seq, kind: r.kind, callId: r.call_id, payload: p(r.payload), createdAt: r.created_at };
  }

  // ---- effects ----
  insertEffect(e: {
    callId: string; tool: string; args: unknown; replay: ReplayPolicy; risk: RiskLevel;
    state: EffectState; attempts: number; idempotencyKey: string; intentSeq: number;
  }) {
    this.db
      .prepare(
        `INSERT INTO effects(call_id,tool,args,replay,risk,state,attempts,idempotency_key,intent_seq,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(e.callId, e.tool, j(e.args), e.replay, e.risk, e.state, e.attempts, e.idempotencyKey, e.intentSeq, this.clock());
  }
  getEffect(callId: string): EffectRow | undefined {
    const r = this.db.prepare("SELECT * FROM effects WHERE call_id=?").get(callId) as any;
    return r && this.effectRow(r);
  }
  effects(): EffectRow[] {
    return (this.db.prepare("SELECT * FROM effects ORDER BY intent_seq").all() as any[]).map((r) => this.effectRow(r));
  }
  private effectRow(r: any): EffectRow {
    return {
      callId: r.call_id, tool: r.tool, args: p(r.args), replay: r.replay, risk: r.risk, state: r.state,
      attempts: r.attempts, idempotencyKey: r.idempotency_key, intentSeq: r.intent_seq,
      resultSeq: r.result_seq, updatedAt: r.updated_at,
    };
  }
  setEffect(callId: string, state: EffectState, resultSeq?: number | null, bumpAttempt = false) {
    this.db
      .prepare(
        `UPDATE effects SET state=?, result_seq=COALESCE(?,result_seq),
           attempts=attempts+?, updated_at=? WHERE call_id=?`,
      )
      .run(state, resultSeq ?? null, bumpAttempt ? 1 : 0, this.clock(), callId);
  }

  // ---- outbox ----
  insertOutbox(o: { id: string; callId: string; summary: string; expiresAt?: number | null }) {
    this.db
      .prepare("INSERT INTO outbox_records(id,call_id,summary,status,expires_at,created_at) VALUES (?,?,?,'PENDING',?,?)")
      .run(o.id, o.callId, o.summary, o.expiresAt ?? null, this.clock());
  }
  private outboxSelect = `SELECT o.*, e.tool, e.args, e.idempotency_key FROM outbox_records o JOIN effects e ON e.call_id=o.call_id`;
  private outboxRow(r: any): OutboxRow {
    return {
      id: r.id, callId: r.call_id, tool: r.tool, args: p(r.args), summary: r.summary, status: r.status,
      cardRef: r.card_ref, notifiedAt: r.notified_at, decidedBy: r.decided_by, decisionNote: r.decision_note, decisionProof: r.decision_proof,
      decidedAt: r.decided_at, expiresAt: r.expires_at ?? null, idempotencyKey: r.idempotency_key, createdAt: r.created_at,
    };
  }
  getOutbox(id: string): OutboxRow | undefined {
    const r = this.db.prepare(`${this.outboxSelect} WHERE o.id=?`).get(id);
    return r ? this.outboxRow(r) : undefined;
  }
  outboxByCall(callId: string): OutboxRow | undefined {
    const r = this.db.prepare(`${this.outboxSelect} WHERE o.call_id=?`).get(callId);
    return r ? this.outboxRow(r) : undefined;
  }
  outbox(status?: OutboxStatus): OutboxRow[] {
    const rows = status
      ? this.db.prepare(`${this.outboxSelect} WHERE o.status=? ORDER BY o.created_at, o.id`).all(status)
      : this.db.prepare(`${this.outboxSelect} ORDER BY o.created_at, o.id`).all();
    return (rows as any[]).map((r) => this.outboxRow(r));
  }
  setOutbox(id: string, status: OutboxStatus, decision?: { by?: string; note?: string; proof?: string }) {
    if (decision) {
      this.db
        .prepare("UPDATE outbox_records SET status=?, decided_by=?, decision_note=?, decision_proof=?, decided_at=? WHERE id=?")
        .run(status, decision.by ?? null, decision.note ?? null, decision.proof ?? null, this.clock(), id);
    } else {
      this.db.prepare("UPDATE outbox_records SET status=? WHERE id=?").run(status, id);
    }
  }
  markNotified(id: string, cardRef?: string) {
    this.db.prepare("UPDATE outbox_records SET notified_at=?, card_ref=? WHERE id=?").run(this.clock(), cardRef ?? null, id);
  }

  // ---- app_state ----
  setState(ns: "memory" | "business", key: string, value: unknown, actor: string | null): number {
    const old = this.db.prepare("SELECT value, version FROM app_state WHERE ns=? AND key=?").get(ns, key) as any;
    const version = old ? old.version + 1 : 1;
    this.db
      .prepare(
        `INSERT INTO app_state(ns,key,value,version,updated_by,updated_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(ns,key) DO UPDATE SET value=excluded.value, version=excluded.version,
           updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
      )
      .run(ns, key, j(value), version, actor, this.clock());
    this.db
      .prepare("INSERT INTO app_state_history(ns,key,old_value,new_value,actor,at) VALUES (?,?,?,?,?,?)")
      .run(ns, key, old?.value ?? null, j(value), actor, this.clock());
    return version;
  }
  state(ns: "memory" | "business"): Record<string, unknown> {
    const rows = this.db.prepare("SELECT key,value FROM app_state WHERE ns=? ORDER BY key").all(ns) as any[];
    return Object.fromEntries(rows.map((r) => [r.key, p(r.value)]));
  }
  stateHistory(): any[] {
    return this.db.prepare("SELECT * FROM app_state_history ORDER BY id").all();
  }

  // ---- inbox ----
  getInbox(requestId: string): { result: any } | undefined {
    const r = this.db.prepare("SELECT result FROM inbox_events WHERE request_id=?").get(requestId) as any;
    return r && { result: p(r.result) };
  }
  insertInbox(e: { requestId: string; source: string; type: string; payload: unknown }) {
    this.db
      .prepare("INSERT INTO inbox_events(request_id,source,type,payload,received_at) VALUES (?,?,?,?,?)")
      .run(e.requestId, e.source, e.type, j(e.payload), this.clock());
  }
  setInboxResult(requestId: string, result: unknown) {
    this.db.prepare("UPDATE inbox_events SET result=? WHERE request_id=?").run(j(result), requestId);
  }

  // ---- timers (local mirror) ----
  upsertTimer(t: { timerId: string; fireAt: number; payload?: unknown }) {
    this.db
      .prepare(
        `INSERT INTO timers(timer_id,fire_at,status,payload) VALUES (?,?,'ARMED',?)
         ON CONFLICT(timer_id) DO UPDATE SET fire_at=excluded.fire_at, status='ARMED', payload=excluded.payload`,
      )
      .run(t.timerId, t.fireAt, j(t.payload));
  }
  setTimerStatus(timerId: string, status: "FIRED" | "CANCELLED") {
    this.db.prepare("UPDATE timers SET status=? WHERE timer_id=?").run(status, timerId);
  }
  timers(): any[] {
    return this.db.prepare("SELECT * FROM timers ORDER BY fire_at").all();
  }

  // ---- audit (hash chain) ----
  audit(actor: string, action: string, detail?: unknown) {
    const last = this.db.prepare("SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1").get() as any;
    const prev = last?.hash ?? GENESIS;
    const at = this.clock();
    const d = detail === undefined ? null : j(detail);
    const hash = createHash("sha256").update(`${prev}|${actor}|${action}|${d ?? ""}|${at}`).digest("hex");
    this.db
      .prepare("INSERT INTO audit_log(actor,action,detail,prev_hash,hash,at) VALUES (?,?,?,?,?,?)")
      .run(actor, action, d, prev, hash, at);
  }
  auditLog(): any[] {
    return (this.db.prepare("SELECT * FROM audit_log ORDER BY seq").all() as any[]).map((r) => ({
      ...r, detail: p(r.detail),
    }));
  }
  /** Returns the seq of the first broken link, or null if the chain is intact. */
  verifyAudit(): number | null {
    let prev = GENESIS;
    for (const r of this.db.prepare("SELECT * FROM audit_log ORDER BY seq").all() as any[]) {
      const h = createHash("sha256")
        .update(`${prev}|${r.actor}|${r.action}|${r.detail ?? ""}|${r.at}`).digest("hex");
      if (r.prev_hash !== prev || r.hash !== h) return r.seq;
      prev = r.hash;
    }
    return null;
  }
}

export interface TaskSummary {
  taskId: string; domain: string; template: string; title: string | null;
  status: TaskStatus; waitOn: WaitOn | null; pendingApprovals: number;
  epoch: number; restartCount: number; createdAt: number; updatedAt: number;
}

/** Cheap read-only peek at a task file (used by list endpoints; never writes, never migrates). */
export function readTaskSummary(path: string): TaskSummary {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    db.pragma("busy_timeout = 5000");
    const m = Object.fromEntries((db.prepare("SELECT key,value FROM meta").all() as any[]).map((r) => [r.key, r.value]));
    const t = db.prepare("SELECT * FROM task WHERE id=1").get() as any;
    const title = db.prepare("SELECT value FROM app_state WHERE ns='business' AND key='title'").get() as any;
    const pend = db.prepare("SELECT COUNT(*) n FROM outbox_records WHERE status='PENDING'").get() as any;
    return {
      taskId: m.task_id, domain: m.domain, template: m.template, title: title ? JSON.parse(title.value) : null,
      status: t.status, waitOn: p(t.wait_on), pendingApprovals: pend.n, epoch: t.epoch,
      restartCount: t.restart_count, createdAt: Number(m.created_at), updatedAt: t.updated_at,
    };
  } finally {
    db.close();
  }
}
