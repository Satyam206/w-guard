-- PostgreSQL only. Run after schema.sql: brings a database created by an older version up to date.
-- Idempotent, so it is safe to run on every start.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded INTEGER NOT NULL DEFAULT 0 CHECK (refunded >= 0);
