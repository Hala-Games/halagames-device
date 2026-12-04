-- Cloudflare D1 schema for the log metadata index.
-- Apply:  npx wrangler d1 execute halagames-logs --remote --file=schema.sql
-- The log body itself lives in R2 at r2_key. Only metadata is stored here.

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
