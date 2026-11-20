import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface TimerRow {
  timerId: string;
  taskId: string;
  domain: string;
  fireAt: number;
  status: "ARMED" | "FIRED" | "CANCELLED";
  attempts: number;
  nextAttemptAt: number;
  payload: unknown;
  createdAt: number;
  firedAt: number | null;
}

export interface FiredEvent {
  requestId: string; // "timer:<timerId>" — receivers dedupe on it, so delivery can be at-least-once
  source: "timer";
  type: "timer.fired";
  domain: string;
  taskId: string;
  payload: { timerId: string; scheduledFor: number; firedAt: number; payload: unknown };
}

export interface TimerServiceOptions {
  dbPath: string;
  deliver: (ev: FiredEvent) => Promise<void>;
  /** Real-time clock (injectable for tests). The virtual offset is added on top. */
  clock?: () => number;
  retryBaseMs?: number;
}

export class TimerService {
  private db: Database.Database;
  private real: () => number;
  private ticking: Promise<TimerRow[]> | null = null;
  private interval: NodeJS.Timeout | null = null;
  private retryBase: number;

  constructor(private o: TimerServiceOptions) {
    this.real = o.clock ?? Date.now;
    this.retryBase = o.retryBaseMs ?? 2000;
    if (o.dbPath !== ":memory:") mkdirSync(dirname(o.dbPath), { recursive: true });
    this.db = new Database(o.dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS timers (
        timer_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, domain TEXT NOT NULL,
        fire_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ARMED','FIRED','CANCELLED')),
        attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
        payload TEXT, created_at INTEGER NOT NULL, fired_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS timers_due ON timers(status, fire_at);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
  }

  close() {
    this.stop();
    this.db.close();
  }

  // ---- virtual clock ("time travel") ----
  get offsetMs(): number {
    const r = this.db.prepare("SELECT v FROM kv WHERE k='offset_ms'").get() as any;
    return r ? Number(r.v) : 0;
  }
  private setOffset(v: number) {
    this.db.prepare("INSERT INTO kv(k,v) VALUES ('offset_ms',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(String(v));
  }
  now(): number {
    return this.real() + this.offsetMs;
  }
  clockInfo() {
    return { now: this.now(), realNow: this.real(), offsetMs: this.offsetMs };
  }

  // ---- CRUD ----
  private row(r: any): TimerRow {
    return {
      timerId: r.timer_id, taskId: r.task_id, domain: r.domain, fireAt: r.fire_at, status: r.status,
      attempts: r.attempts, nextAttemptAt: r.next_attempt_at, payload: r.payload ? JSON.parse(r.payload) : null,
      createdAt: r.created_at, firedAt: r.fired_at,
    };
  }
  get(id: string): TimerRow | undefined {
    const r = this.db.prepare("SELECT * FROM timers WHERE timer_id=?").get(id);
    return r ? this.row(r) : undefined;
  }
  list(f: { taskId?: string; status?: string } = {}): TimerRow[] {
    const w: string[] = [], a: unknown[] = [];
    if (f.taskId) { w.push("task_id=?"); a.push(f.taskId); }
    if (f.status) { w.push("status=?"); a.push(f.status); }
    const sql = `SELECT * FROM timers ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY fire_at, timer_id`;
    return (this.db.prepare(sql).all(...a) as any[]).map((r) => this.row(r));
  }

  /** Idempotent on timerId: re-registering returns the existing row untouched. */
  create(t: { timerId: string; taskId: string; domain: string; fireAt?: number; delayMs?: number; payload?: unknown }): { timer: TimerRow; created: boolean } {
    const ex = this.get(t.timerId);
    if (ex) return { timer: ex, created: false };
    const now = this.now();
    const fireAt = t.fireAt ?? now + (t.delayMs ?? NaN);
    if (!Number.isFinite(fireAt)) throw new Error("fireAt or delayMs required");
    this.db
      .prepare("INSERT INTO timers(timer_id,task_id,domain,fire_at,status,payload,created_at) VALUES (?,?,?,?, 'ARMED', ?, ?)")
      .run(t.timerId, t.taskId, t.domain, fireAt, JSON.stringify(t.payload ?? null), now);
    return { timer: this.get(t.timerId)!, created: true };
  }

  cancel(id: string): TimerRow | undefined {
    this.db.prepare("UPDATE timers SET status='CANCELLED' WHERE timer_id=? AND status='ARMED'").run(id);
    return this.get(id);
  }

  // ---- firing ----
  /** Fire everything due. Re-entrant calls share one in-flight pass. */
  tick(): Promise<TimerRow[]> {
    if (this.ticking) return this.ticking;
    this.ticking = this.doTick().finally(() => { this.ticking = null; });
    return this.ticking;
  }

  private async doTick(): Promise<TimerRow[]> {
    const now = this.now();
    const due = (this.db
      .prepare("SELECT * FROM timers WHERE status='ARMED' AND fire_at<=? AND next_attempt_at<=? ORDER BY fire_at, timer_id")
      .all(now, now) as any[]).map((r) => this.row(r));
    const fired: TimerRow[] = [];
    for (const t of due) {
      try {
        await this.o.deliver({
          requestId: `timer:${t.timerId}`, source: "timer", type: "timer.fired", domain: t.domain, taskId: t.taskId,
          payload: { timerId: t.timerId, scheduledFor: t.fireAt, firedAt: now, payload: t.payload },
        });
        // Only mark FIRED after the receiver acknowledged. A crash in between => redelivery, deduped by requestId.
        this.db.prepare("UPDATE timers SET status='FIRED', fired_at=? WHERE timer_id=? AND status='ARMED'").run(now, t.timerId);
        fired.push(this.get(t.timerId)!);
      } catch {
        const attempts = t.attempts + 1;
        const backoff = Math.min(this.retryBase * 2 ** (attempts - 1), 5 * 60_000);
        this.db.prepare("UPDATE timers SET attempts=?, next_attempt_at=? WHERE timer_id=?").run(attempts, now + backoff, t.timerId);
      }
    }
    return fired;
  }

  /** Time travel: shift the virtual clock forward and fire what became due. */
  async advance(ms: number): Promise<{ clock: ReturnType<TimerService["clockInfo"]>; fired: TimerRow[] }> {
    if (!(ms > 0)) throw new Error("ms must be > 0");
    this.setOffset(this.offsetMs + ms);
    const fired = await this.tick();
    return { clock: this.clockInfo(), fired };
  }
  resetClock() {
    this.setOffset(0);
  }

  /** Fire one timer immediately (debug), regardless of fire_at. */
  async fireNow(id: string): Promise<TimerRow | undefined> {
    const t = this.get(id);
    if (!t || t.status !== "ARMED") return t;
    this.db.prepare("UPDATE timers SET fire_at=?, next_attempt_at=0 WHERE timer_id=?").run(this.now(), id);
    await this.tick();
    return this.get(id);
  }

  start(intervalMs = 1000) {
    if (this.interval) return;
    this.interval = setInterval(() => void this.tick().catch(() => {}), intervalMs);
    this.interval.unref?.();
  }
  stop() {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
  }
}
