-- Add owner identity to grouping rows created by the deployed initial schema.
ALTER TABLE links ADD COLUMN user_id TEXT REFERENCES users(id);
ALTER TABLE mail_ids ADD COLUMN user_id TEXT REFERENCES users(id);
ALTER TABLE people ADD COLUMN user_id TEXT REFERENCES users(id);

UPDATE links
SET user_id = (SELECT user_id FROM items WHERE items.id = links.item_id)
WHERE user_id IS NULL;

UPDATE mail_ids
SET user_id = (SELECT user_id FROM items WHERE items.id = mail_ids.item_id)
WHERE user_id IS NULL;

UPDATE people
SET user_id = (SELECT user_id FROM items WHERE items.id = people.item_id)
WHERE user_id IS NULL;

CREATE INDEX links_user_value ON links (user_id, value);
CREATE INDEX mail_ids_user_value ON mail_ids (user_id, value);
CREATE INDEX people_user_person ON people (user_id, source, person_id);
CREATE UNIQUE INDEX rules_one_active_origin ON rules (user_id, item_id) WHERE active = 1;
