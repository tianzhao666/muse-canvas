ALTER TABLE usage_log ADD COLUMN source TEXT NOT NULL DEFAULT 'muse';
--> statement-breakpoint
ALTER TABLE usage_log ADD COLUMN amount REAL;
--> statement-breakpoint
ALTER TABLE usage_log ADD COLUMN unit TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE usage_log SET source = 'api-auto' WHERE kind LIKE 'api-%';
