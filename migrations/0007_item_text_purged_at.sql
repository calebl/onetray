-- When an item's message words were blanked after it had been processed for the retention period; NULL while it still has them.
ALTER TABLE items ADD COLUMN text_purged_at TEXT;
