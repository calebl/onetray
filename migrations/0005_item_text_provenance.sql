ALTER TABLE items
  ADD COLUMN text_is_excerpt INTEGER NOT NULL DEFAULT 0
  CHECK (text_is_excerpt IN (0, 1));

UPDATE items
SET text_is_excerpt = 1
WHERE external_key LIKE 'reading:%';
