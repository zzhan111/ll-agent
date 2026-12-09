import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

export type Domain = "tech" | "finance";

const INBOX_SQL = `
      CREATE TABLE IF NOT EXISTS inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,                    -- dingtalk.bot | dingtalk.card
        dedupe_key TEXT NOT NULL UNIQUE,       -- business id (msgId / callbackId), not the transport frame id
        payload TEXT NOT NULL,
        frame_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('PENDING','DONE','DEAD')),   -- DEAD: gave up after maxAttempts
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL,
        last_status INTEGER, last_error TEXT,
        created_at INTEGER NOT NULL, done_at INTEGER
      )
`;

export interface ApprovalRecord {
  outboxId: string;
  domain: Domain;
  taskId: string;
  tool: string;
  args: unknown;
  summary: string;
  status: string;
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: number;
  decidedAt: number | null;
  expiresAt: number | null;
  card: unknown;
  /** Live card delivery reference; null until the card reached DingTalk (or when no transport is configured). */
  cardRef: string | null;
  /** Last live card delivery/update error, kept so it is visible and retryable. */
  cardError: string | null;
  /** Card facts verified by the tool proxy (sandbox_jobs), never taken from tool args. */
  machine: MachineFacts | null;
  /** requestId of the decision already sent to the host; its retries must reach the host even after expiry. */
  forwardedRequestId: string | null;
  forwardedDecision: string | null;
}

export interface MachineFacts {
  artifactHash: string | null;
  affectedPaths: string[] | null;
  checksSummary: string | null;
  rollbackHint: string | null;
}

export interface ImMessage {
  id: number;
  channel: string;
  kind: string;
  toUser: string | null;
  payload: unknown;
  createdAt: number;
}

export type IdemClaim =
  | { kind: "new" }
  | { kind: "busy" }
  | { kind: "conflict"; route: string }
  | { kind: "replay"; statusCode: number; response: string };

export class GatewayDb {
  readonly db: Database.Database;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS idem (
        request_id TEXT PRIMARY KEY,
        route TEXT NOT NULL,
        status_code INTEGER,          -- NULL while the request is in progress
        response TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY, domain TEXT NOT NULL, template TEXT NOT NULL, title TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS approvals (
        outbox_id TEXT PRIMARY KEY, domain TEXT NOT NULL, task_id TEXT NOT NULL, tool TEXT NOT NULL,
        args TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
        decided_by TEXT, decision_note TEXT, created_at INTEGER NOT NULL, decided_at INTEGER, expires_at INTEGER, card TEXT
      );
      CREATE INDEX IF NOT EXISTS approvals_status ON approvals(status, created_at);
      ${INBOX_SQL};
      CREATE INDEX IF NOT EXISTS inbox_due ON inbox(status, next_at);
      CREATE TABLE IF NOT EXISTS im_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, kind TEXT NOT NULL, to_user TEXT,
        payload TEXT NOT NULL, created_at INTEGER NOT NULL
      );
    `);
    const approvalCols = this.db.prepare("PRAGMA table_info(approvals)").all() as { name: string }[];
    if (!approvalCols.some((c) => c.name === "expires_at")) {
      this.db.exec("ALTER TABLE approvals ADD COLUMN expires_at INTEGER");
    }
    if (!approvalCols.some((c) => c.name === "card_ref")) this.db.exec("ALTER TABLE approvals ADD COLUMN card_ref TEXT");
    if (!approvalCols.some((c) => c.name === "card_error")) this.db.exec("ALTER TABLE approvals ADD COLUMN card_error TEXT");
    if (!approvalCols.some((c) => c.name === "machine")) this.db.exec("ALTER TABLE approvals ADD COLUMN machine TEXT");
    if (!approvalCols.some((c) => c.name === "forwarded_request_id")) this.db.exec("ALTER TABLE approvals ADD COLUMN forwarded_request_id TEXT");
    if (!approvalCols.some((c) => c.name === "forwarded_decision")) this.db.exec("ALTER TABLE approvals ADD COLUMN forwarded_decision TEXT");
    // Inbox tables created before the DEAD state existed carry the old CHECK constraint: rebuild them in place.
    const inboxSql = (this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='inbox'").get() as { sql: string } | undefined)?.sql ?? "";
    if (inboxSql && !inboxSql.includes("'DEAD'")) {
      this.db.transaction(() => {
        this.db.exec("ALTER TABLE inbox RENAME TO inbox_old");
        this.db.exec(INBOX_SQL);
        this.db.exec("INSERT INTO inbox SELECT * FROM inbox_old");
        this.db.exec("DROP TABLE inbox_old");
        this.db.exec("CREATE INDEX IF NOT EXISTS inbox_due ON inbox(status, next_at)");
      })();
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS approvals_task ON approvals(domain, task_id)");
  }

  close() {
    this.db.close();
  }

  // ---- idempotency ----

  /**
   * Atomically claim `requestId`. An in-progress row older than `staleMs` is assumed to belong to a
   * crashed attempt and is taken over (the kernel dedupes on requestId anyway).
   */
  claim(requestId: string, route: string, now: number, staleMs: number): IdemClaim {
    return this.db.transaction((): IdemClaim => {
      const row = this.db.prepare("SELECT * FROM idem WHERE request_id=?").get(requestId) as any;
      if (!row) {
        this.db.prepare("INSERT INTO idem(request_id,route,status_code,response,created_at) VALUES (?,?,NULL,NULL,?)").run(requestId, route, now);
        return { kind: "new" };
      }
      if (row.route !== route) return { kind: "conflict", route: row.route };
      if (row.status_code != null) return { kind: "replay", statusCode: row.status_code, response: row.response };
      if (now - row.created_at > staleMs) {
        this.db.prepare("UPDATE idem SET created_at=? WHERE request_id=?").run(now, requestId);
        return { kind: "new" };
      }
      return { kind: "busy" };
    }).immediate();
  }

  /**
   * Startup only (the gateway is a single process): in-progress rows can only be left by a previous process that
   * died mid-request, so drop them instead of making their retries wait out `staleMs`. The kernel and hosts dedupe
   * on requestId, so the retry cannot double-apply.
   */
  releaseOrphanedClaims(): number {
    return this.db.prepare("DELETE FROM idem WHERE status_code IS NULL").run().changes;
  }

  complete(requestId: string, statusCode: number, response: string) {
    this.db.prepare("UPDATE idem SET status_code=?, response=? WHERE request_id=?").run(statusCode, response, requestId);
  }

  release(requestId: string) {
    this.db.prepare("DELETE FROM idem WHERE request_id=? AND status_code IS NULL").run(requestId);
  }

  // ---- tasks ----

  recordTask(taskId: string, domain: Domain, template: string, title: string | null, now: number) {
    this.db.prepare("INSERT OR IGNORE INTO tasks(task_id,domain,template,title,created_at) VALUES (?,?,?,?,?)").run(taskId, domain, template, title, now);
  }

  getTask(taskId: string) {
    return this.db.prepare("SELECT * FROM tasks WHERE task_id=?").get(taskId) as
      | { task_id: string; domain: Domain; template: string; title: string | null; created_at: number }
      | undefined;
  }

  // ---- approvals ----

  /** Returns true if the row was newly inserted. */
  insertApproval(a: { outboxId: string; domain: Domain; taskId: string; tool: string; args: unknown; summary: string; card: unknown; createdAt: number; expiresAt?: number | null; machine?: MachineFacts | null }): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO approvals(outbox_id,domain,task_id,tool,args,summary,status,created_at,expires_at,card,machine)
         VALUES (?,?,?,?,?,?,'PENDING',?,?,?,?)`,
      )
      .run(a.outboxId, a.domain, a.taskId, a.tool, JSON.stringify(a.args ?? null), a.summary, a.createdAt, a.expiresAt ?? null, JSON.stringify(a.card), a.machine ? JSON.stringify(a.machine) : null);
    return r.changes === 1;
  }

  getApproval(outboxId: string): ApprovalRecord | undefined {
    const r = this.db.prepare("SELECT * FROM approvals WHERE outbox_id=?").get(outboxId);
    return r ? toApproval(r) : undefined;
  }

  listApprovals(status?: string): ApprovalRecord[] {
    const rows = status
      ? this.db.prepare("SELECT * FROM approvals WHERE status=? ORDER BY created_at DESC, rowid DESC").all(status)
      : this.db.prepare("SELECT * FROM approvals ORDER BY created_at DESC, rowid DESC").all();
    return rows.map(toApproval);
  }

  listTaskApprovals(domain: Domain, taskId: string): ApprovalRecord[] {
    return this.db.prepare("SELECT * FROM approvals WHERE domain=? AND task_id=? ORDER BY created_at, rowid").all(domain, taskId).map(toApproval);
  }

  setCardDelivery(outboxId: string, d: { ref?: string | null; error?: string | null }) {
    this.db
      .prepare("UPDATE approvals SET card_ref=COALESCE(?,card_ref), card_error=? WHERE outbox_id=?")
      .run(d.ref ?? null, d.error ?? null, outboxId);
  }

  countApprovals(status: string): number {
    return (this.db.prepare("SELECT COUNT(*) n FROM approvals WHERE status=?").get(status) as { n: number }).n;
  }

  /** Records a decision on a still-PENDING row. Returns true if the row changed. */
  /** `evenIfExpired`: the host accepted a decision forwarded before the row expired locally; record it. */
  decideApproval(outboxId: string, d: { status: string; by: string; note: string | null; at: number; card: unknown }, o: { evenIfExpired?: boolean } = {}): boolean {
    return (
      this.db
        .prepare(`UPDATE approvals SET status=?, decided_by=?, decision_note=?, decided_at=?, card=? WHERE outbox_id=? AND status IN ('PENDING'${o.evenIfExpired ? ",'EXPIRED'" : ""})`)
        .run(d.status, d.by, d.note, d.at, JSON.stringify(d.card), outboxId).changes === 1
    );
  }

  /** Marks a PENDING approval row EXPIRED. Returns true if the row changed. */
  expireApproval(outboxId: string, at: number): boolean {
    return (
      this.db
        .prepare("UPDATE approvals SET status='EXPIRED', decided_at=? WHERE outbox_id=? AND status='PENDING'")
        .run(at, outboxId).changes === 1
    );
  }

  // ---- durable inbox for DingTalk Stream frames (ACK after this insert, deliver asynchronously) ----

  /** Stores a frame once per business key. Returns false when it was already stored (a redelivery). */
  enqueueInbox(i: { kind: string; dedupeKey: string; payload: unknown; frameId: string | null; now: number }): boolean {
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO inbox(kind,dedupe_key,payload,frame_id,status,next_at,created_at) VALUES (?,?,?,?,'PENDING',?,?)")
        .run(i.kind, i.dedupeKey, JSON.stringify(i.payload), i.frameId, i.now, i.now).changes === 1
    );
  }
  dueInbox(now: number, limit = 20, afterId = 0): InboxItem[] {
    return (this.db.prepare("SELECT * FROM inbox WHERE status='PENDING' AND next_at<=? AND id>? ORDER BY id LIMIT ?").all(now, afterId, limit) as any[]).map(toInbox);
  }
  /** Operator replay of a DEAD (or stuck) item: back to PENDING, due now, attempts reset. */
  retryInboxNow(id: number, now: number): boolean {
    return this.db.prepare("UPDATE inbox SET status='PENDING', attempts=0, next_at=?, done_at=NULL WHERE id=? AND status IN ('DEAD','PENDING')").run(now, id).changes === 1;
  }
  /** Records the first decision forwarded to the host for an approval. */
  markDecisionForwarded(outboxId: string, requestId: string, decision: string) {
    this.db.prepare("UPDATE approvals SET forwarded_request_id=?, forwarded_decision=? WHERE outbox_id=? AND forwarded_request_id IS NULL").run(requestId, decision, outboxId);
  }
  finishInbox(id: number, status: number, now: number) {
    this.db.prepare("UPDATE inbox SET status='DONE', attempts=attempts+1, last_status=?, last_error=NULL, done_at=? WHERE id=?").run(status, now, id);
  }
  retryInbox(id: number, d: { status: number | null; error: string; nextAt: number }) {
    this.db.prepare("UPDATE inbox SET attempts=attempts+1, last_status=?, last_error=?, next_at=? WHERE id=?").run(d.status, d.error, d.nextAt, id);
  }
  deadInbox(id: number, d: { status: number | null; error: string; now: number }) {
    this.db.prepare("UPDATE inbox SET status='DEAD', attempts=attempts+1, last_status=?, last_error=?, done_at=? WHERE id=?").run(d.status, d.error, d.now, id);
  }
  listInbox(status?: string, limit = 200): InboxItem[] {
    const rows = status
      ? this.db.prepare("SELECT * FROM inbox WHERE status=? ORDER BY id DESC LIMIT ?").all(status, limit)
      : this.db.prepare("SELECT * FROM inbox ORDER BY id DESC LIMIT ?").all(limit);
    return (rows as any[]).map(toInbox);
  }

  // ---- IM outbox (mock outbound DingTalk/WeCom traffic) ----

  pushIm(m: { channel: string; kind: string; toUser: string | null; payload: unknown; createdAt: number }): number {
    return Number(
      this.db.prepare("INSERT INTO im_outbox(channel,kind,to_user,payload,created_at) VALUES (?,?,?,?,?)").run(m.channel, m.kind, m.toUser, JSON.stringify(m.payload), m.createdAt)
        .lastInsertRowid,
    );
  }

  listIm(limit = 200): ImMessage[] {
    return (this.db.prepare("SELECT * FROM im_outbox ORDER BY id DESC LIMIT ?").all(limit) as any[]).map((r) => ({
      id: r.id,
      channel: r.channel,
      kind: r.kind,
      toUser: r.to_user,
      payload: JSON.parse(r.payload),
      createdAt: r.created_at,
    }));
  }
}

export interface InboxItem {
  id: number;
  kind: string;
  dedupeKey: string;
  payload: any;
  frameId: string | null;
  status: "PENDING" | "DONE" | "DEAD";
  attempts: number;
  nextAt: number;
  lastStatus: number | null;
  lastError: string | null;
  createdAt: number;
}

function toInbox(r: any): InboxItem {
  return {
    id: r.id, kind: r.kind, dedupeKey: r.dedupe_key, payload: JSON.parse(r.payload), frameId: r.frame_id, status: r.status,
    attempts: r.attempts, nextAt: r.next_at, lastStatus: r.last_status, lastError: r.last_error, createdAt: r.created_at,
  };
}

function toApproval(r: any): ApprovalRecord {
  return {
    outboxId: r.outbox_id,
    domain: r.domain,
    taskId: r.task_id,
    tool: r.tool,
    args: JSON.parse(r.args),
    summary: r.summary,
    status: r.status,
    decidedBy: r.decided_by,
    decisionNote: r.decision_note,
    createdAt: r.created_at,
    decidedAt: r.decided_at,
    expiresAt: r.expires_at ?? null,
    card: r.card ? JSON.parse(r.card) : null,
    cardRef: r.card_ref ?? null,
    cardError: r.card_error ?? null,
    machine: r.machine ? JSON.parse(r.machine) : null,
    forwardedRequestId: r.forwarded_request_id ?? null,
    forwardedDecision: r.forwarded_decision ?? null,
  };
}
