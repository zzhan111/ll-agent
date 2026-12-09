export const SCHEMA_VERSION = 1;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS task (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL CHECK (status IN ('RUNNING','SLEEPING','DONE','FAILED')),
  wait_on TEXT,
  epoch INTEGER NOT NULL DEFAULT 0,
  restart_count INTEGER NOT NULL DEFAULT 0,
  dirty INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS transcript (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN
    ('user','assistant','tool_intent','tool_result','interrupted','system','memory_note')),
  call_id TEXT,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS transcript_no_update BEFORE UPDATE ON transcript
  BEGIN SELECT RAISE(ABORT, 'transcript is append-only'); END;
CREATE TRIGGER IF NOT EXISTS transcript_no_delete BEFORE DELETE ON transcript
  BEGIN SELECT RAISE(ABORT, 'transcript is append-only'); END;

CREATE TABLE IF NOT EXISTS effects (
  call_id TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,
  replay TEXT NOT NULL DEFAULT 'unsafe' CHECK (replay IN ('safe','unsafe')),
  risk TEXT NOT NULL DEFAULT 'write' CHECK (risk IN ('read','write')),
  state TEXT NOT NULL CHECK (state IN
    ('INTENT','PENDING_APPROVAL','DONE','ERROR','INTERRUPTED','REJECTED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT NOT NULL,
  intent_seq INTEGER NOT NULL REFERENCES transcript(seq),
  result_seq INTEGER REFERENCES transcript(seq),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox_records (
  id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL UNIQUE REFERENCES effects(call_id),
  summary TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN
    ('PENDING','APPROVED','REJECTED','EXECUTING','EXECUTED','FAILED','INTERRUPTED','EXPIRED')),
  card_ref TEXT,
  notified_at INTEGER,
  decided_by TEXT,
  decision_note TEXT,
  decision_proof TEXT,
  decided_at INTEGER,
  expires_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS app_state (
  ns TEXT NOT NULL CHECK (ns IN ('memory','business')),
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ns, key)
);
CREATE TABLE IF NOT EXISTS app_state_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ns TEXT NOT NULL, key TEXT NOT NULL,
  old_value TEXT, new_value TEXT NOT NULL,
  actor TEXT, at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS inbox_events (
  request_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  result TEXT,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS timers (
  timer_id TEXT PRIMARY KEY,
  fire_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ARMED','FIRED','CANCELLED')),
  payload TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  at INTEGER NOT NULL
);
`;
