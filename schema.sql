-- Cloudflare D1 schema for the log metadata index.
-- The log body itself lives in R2 at r2_key. Only metadata is stored here.
--
-- A NEW database:
--   npx wrangler d1 execute halagames-logs --remote --file=schema.sql
--
-- An EXISTING database: that command does NOTHING here, because every statement
-- below is IF NOT EXISTS. Adding a column to a live table needs its own ALTER,
-- and until it runs, ingest fails with "table logs has no column named draft"
-- AFTER the body is already in R2 -- the log is written and then unreachable.
-- So run the migrations before deploying code that selects a new column.
--
-- Migrations, in order. Each one is safe to re-run only in the sense that it
-- errors harmlessly with "duplicate column name" if it already applied.
--
--   2026-12-03  type
--     ALTER TABLE logs ADD COLUMN type TEXT NOT NULL DEFAULT ''
--     CREATE INDEX IF NOT EXISTS idx_logs_type_created ON logs (type, created_at DESC)
--
--   2026-12-04  draft + confirmed_at
--     ALTER TABLE logs ADD COLUMN draft INTEGER NOT NULL DEFAULT 0
--     ALTER TABLE logs ADD COLUMN confirmed_at INTEGER

CREATE TABLE IF NOT EXISTS logs (
  id         TEXT    PRIMARY KEY,
  r2_key     TEXT    NOT NULL,
  game_id    TEXT    NOT NULL,
  level_id   TEXT    NOT NULL,
  type       TEXT    NOT NULL,
  -- 1 means the row was submitted as a draft. It never changes after the insert
  -- the current state is derived from confirmed_at and the row's age, see logState
  draft        INTEGER NOT NULL DEFAULT 0,
  -- Set by a client calling confirm with action keep. NULL means it never answered
  confirmed_at INTEGER,
  created_at INTEGER NOT NULL   -- Unix epoch milliseconds
);

-- Listing is always ordered by time, so created_at leads every index.
CREATE INDEX IF NOT EXISTS idx_logs_created_at ON logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_logs_game_created ON logs (game_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_logs_level_created ON logs (level_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_logs_type_created ON logs (type, created_at DESC);
