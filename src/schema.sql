-- Portable subset: runs unchanged on PostgreSQL and SQLite.
-- Timestamps are ISO-8601 strings written by the app (injected clock), so
-- behaviour is deterministic and testable. Money is integer minor units.

-- Door-level dedupe. One row per inbound event (webhook id, message id, ...).
CREATE TABLE IF NOT EXISTS events (
  event_id     TEXT PRIMARY KEY,
  source       TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('processing', 'done', 'failed')),
  attempts     INTEGER NOT NULL DEFAULT 1,
  lease_until  TEXT NOT NULL,          -- a crashed 'processing' event can be reclaimed after this
  result_json  TEXT,
  received_at  TEXT NOT NULL,
  completed_at TEXT
);

-- Domain table the reference agent mutates. version is the optimistic lock.
CREATE TABLE IF NOT EXISTS orders (
  id      TEXT PRIMARY KEY,
  amount  INTEGER NOT NULL CHECK (amount >= 0),
  status  TEXT NOT NULL CHECK (status IN ('paid', 'refunded')),
  version INTEGER NOT NULL DEFAULT 1
);

-- Idempotency ledger AND evidence receipt, one row per guarded write attempt.
--   started   : claimed, side effect not yet confirmed
--   succeeded : side effect confirmed, output_json holds the saved result
--   blocked   : guard or tool refused; nothing happened (reason says why)
--   unknown   : side effect may or may not have happened -> needs a human
CREATE TABLE IF NOT EXISTS tool_executions (
  idempotency_key TEXT PRIMARY KEY,
  event_id        TEXT NOT NULL,
  tool            TEXT NOT NULL,
  subject         TEXT,                -- entity touched (e.g. order id); used for prerequisite checks
  input_hash      TEXT NOT NULL,       -- sha256 of canonical input; detects key reuse with different args
  input_json      TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('started', 'succeeded', 'blocked', 'unknown')),
  reason          TEXT,
  output_json     TEXT,
  created_at      TEXT NOT NULL,
  completed_at    TEXT
);

CREATE INDEX IF NOT EXISTS tool_executions_run
  ON tool_executions (event_id, tool, subject);
