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
  world(): any[] {
    return (this.db.prepare("SELECT * FROM world_effects ORDER BY id").all() as any[]).map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }
  log(at: number, caller: string | null, tool: string | null, taskId: string | null, outcome: string, detail?: unknown) {
    this.db.prepare("INSERT INTO call_log(at,caller,tool,task_id,outcome,detail) VALUES (?,?,?,?,?,?)")
      .run(at, caller, tool, taskId, outcome, detail === undefined ? null : JSON.stringify(detail));
  }
  callLog(): any[] { return this.db.prepare("SELECT * FROM call_log ORDER BY id").all(); }
}
