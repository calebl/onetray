-- When an item's message words were blanked after it had been processed for the retention period; NULL while it still has them.
ALTER TABLE items ADD COLUMN text_purged_at TEXT;

-- Serves the retention pass, which has no user to filter by and runs every 5 minutes.
CREATE INDEX items_text_due ON items (processed_at) WHERE state = 'processed' AND text_purged_at IS NULL;
