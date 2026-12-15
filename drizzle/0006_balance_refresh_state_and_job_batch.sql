CREATE TABLE balance_refresh_state (
  id INTEGER PRIMARY KEY,
  pending_since INTEGER,
  pending_again INTEGER NOT NULL DEFAULT 0,
  last_reason TEXT NOT NULL DEFAULT '',
  last_error TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
ALTER TABLE api_jobs ADD COLUMN batch_id TEXT NOT NULL DEFAULT '';
