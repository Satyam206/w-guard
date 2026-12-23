CREATE TABLE IF NOT EXISTS write_guard_actions (
  key              TEXT PRIMARY KEY,
  payload_hash     TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed_terminal', 'in_doubt')),
  response_json    JSONB,
  error_text       TEXT,
  lease_owner      TEXT,
  lease_expires_at TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS write_guard_actions_status_lease_idx
  ON write_guard_actions (status, lease_expires_at);
