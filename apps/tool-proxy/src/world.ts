import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** Proxy-side state: idempotency ledger + the "outside world" mock systems write here. */
export class ProxyDb {
  readonly db: Database.Database;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS idem (
        key TEXT PRIMARY KEY, tool TEXT NOT NULL, task_id TEXT NOT NULL, args_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('IN_FLIGHT','DONE','ERROR')),
        http_status INTEGER, response TEXT, started_at INTEGER NOT NULL, finished_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS world_effects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        idem_key TEXT NOT NULL UNIQUE,   -- downstream-side dedupe, like a real API's external ref
        system TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS call_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, caller TEXT, tool TEXT, task_id TEXT,
        outcome TEXT NOT NULL, detail TEXT
      );
      CREATE TABLE IF NOT EXISTS sandbox_jobs (
        idem_key TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('RUNNING','DONE','FAILED')),
        container_id TEXT,
        candidate_sha TEXT,
        changed_files TEXT,
        checks_json TEXT,
        result_json TEXT,
        launch_count INTEGER NOT NULL DEFAULT 1,
        started_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS external_intents (
        idem_key TEXT PRIMARY KEY, started_at INTEGER NOT NULL
      );
    `);
  }
  close() { this.db.close(); }

  /** Insert-or-return-existing: at most one world effect per idempotency key. */
  record(key: string, system: string, kind: string, payload: unknown, now: number): { id: number; payload: any; deduped: boolean } {
    const ex = this.db.prepare("SELECT id, payload FROM world_effects WHERE idem_key=?").get(key) as any;
    if (ex) return { id: ex.id, payload: JSON.parse(ex.payload), deduped: true };
    const r = this.db
      .prepare("INSERT INTO world_effects(idem_key,system,kind,payload,created_at) VALUES (?,?,?,?,?)")
      .run(key, system, kind, JSON.stringify(payload), now);
    return { id: Number(r.lastInsertRowid), payload, deduped: false };
  }
  world(taskId?: string): any[] {
    const rows = taskId
      ? this.db.prepare("SELECT * FROM world_effects WHERE substr(idem_key, 1, ?) = ? ORDER BY id").all(taskId.length + 1, `${taskId}:`)
      : this.db.prepare("SELECT * FROM world_effects ORDER BY id").all();
    return (rows as any[]).map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }
  /** Host-verified result of a finished sandbox job for this task and candidate SHA. */
  sandboxEvidence(taskId: string, candidateSha: string): { changedFiles: string[]; checks: { summary: string; rounds: number } | null; diffSummary: string | null; baseSha: string | null; baseBranch: string | null } | undefined {
    const r = this.db
      .prepare("SELECT changed_files, checks_json, result_json FROM sandbox_jobs WHERE task_id=? AND candidate_sha=? AND status='DONE' ORDER BY finished_at DESC LIMIT 1")
      .get(taskId, candidateSha) as any;
    if (!r) return undefined;
    const res = r.result_json ? JSON.parse(r.result_json) : {};
    return {
      changedFiles: r.changed_files ? JSON.parse(r.changed_files) : [],
      checks: r.checks_json ? JSON.parse(r.checks_json) : null,
      diffSummary: res.diffSummary ?? null,
      baseSha: res.baseSha ?? null,
      baseBranch: typeof res.baseBranch === "string" ? res.baseBranch : null,
    };
  }
  log(at: number, caller: string | null, tool: string | null, taskId: string | null, outcome: string, detail?: unknown) {
    this.db.prepare("INSERT INTO call_log(at,caller,tool,task_id,outcome,detail) VALUES (?,?,?,?,?,?)")
      .run(at, caller, tool, taskId, outcome, detail === undefined ? null : JSON.stringify(detail));
  }
  callLog(): any[] { return this.db.prepare("SELECT * FROM call_log ORDER BY id").all(); }

  getSandboxJob(idemKey: string): any | undefined {
    return this.db.prepare("SELECT * FROM sandbox_jobs WHERE idem_key=?").get(idemKey);
  }
  insertSandboxJob(j: { idemKey: string; taskId: string; containerId: string; startedAt: number }) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO sandbox_jobs(idem_key,task_id,status,container_id,launch_count,started_at)
         VALUES (?,?,'RUNNING',?,1,?)`,
      )
      .run(j.idemKey, j.taskId, j.containerId, j.startedAt);
  }
  /** The container a crashed attempt started is gone: record the explicit second launch. */
  relaunchSandboxJob(idemKey: string, startedAt: number) {
    this.db
      .prepare("UPDATE sandbox_jobs SET status='RUNNING', launch_count=launch_count+1, started_at=?, finished_at=NULL WHERE idem_key=?")
      .run(startedAt, idemKey);
  }
  /** Diagnostic columns are only ever filled in, never wiped (COALESCE). */
  finishSandboxJob(
    idemKey: string,
    d: {
      status: "DONE" | "FAILED";
      containerId?: string | null;
      candidateSha?: string | null;
      changedFiles?: string[];
      checks?: unknown;
      result?: unknown;
      finishedAt: number;
    },
  ) {
    this.db
      .prepare(
        `UPDATE sandbox_jobs
         SET status=?, container_id=COALESCE(?,container_id), candidate_sha=COALESCE(?,candidate_sha),
             changed_files=COALESCE(?,changed_files), checks_json=COALESCE(?,checks_json), result_json=COALESCE(?,result_json), finished_at=?
         WHERE idem_key=?`,
      )
      .run(
        d.status,
        d.containerId ?? null,
        d.candidateSha ?? null,
        d.changedFiles ? JSON.stringify(d.changedFiles) : null,
        d.checks !== undefined ? JSON.stringify(d.checks) : null,
        d.result !== undefined ? JSON.stringify(d.result) : null,
        d.finishedAt,
        idemKey,
      );
  }
  /** Marks a still-RUNNING job FAILED with its error; a row already finished (e.g. by the check fuse) is left as is. */
  failRunningSandboxJob(idemKey: string, error: { code: string; message: string; status: number }, finishedAt: number) {
    this.db
      .prepare("UPDATE sandbox_jobs SET status='FAILED', result_json=?, finished_at=? WHERE idem_key=? AND status='RUNNING'")
      .run(JSON.stringify(error), finishedAt, idemKey);
  }

  /** The world effect already recorded under this key, if any. */
  effect(key: string): { id: number; payload: any } | undefined {
    const r = this.db.prepare("SELECT id, payload FROM world_effects WHERE idem_key=?").get(key) as any;
    return r ? { id: r.id, payload: JSON.parse(r.payload) } : undefined;
  }

  /**
   * Guard for a live external write: "done" (effect already recorded — return it, do not call out again),
   * "unknown" (an earlier attempt started the call and died before recording — the outcome must be
   * verified by a human / read tool, never blindly re-sent) or "fresh" (intent recorded, go ahead).
   */
  beginExternal(key: string, now: number): { kind: "done"; effect: { id: number; payload: any } } | { kind: "unknown" } | { kind: "fresh" } {
    return this.db.transaction(() => {
      const done = this.effect(key);
      if (done) return { kind: "done" as const, effect: done };
      const r = this.db.prepare("INSERT OR IGNORE INTO external_intents(idem_key, started_at) VALUES (?,?)").run(key, now);
      return r.changes === 1 ? { kind: "fresh" as const } : { kind: "unknown" as const };
    }).immediate();
  }
  /** The external system definitively refused the call: a retry may send it again. */
  abandonExternal(key: string) {
    this.db.prepare("DELETE FROM external_intents WHERE idem_key=?").run(key);
  }
}
