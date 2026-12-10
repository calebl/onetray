-- Safe only before any account was connected under an unscoped id; live Durable Objects cannot be renamed by D1.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE account_id_scope_map (
  old_id TEXT PRIMARY KEY,
  new_id TEXT NOT NULL UNIQUE
);

INSERT INTO account_id_scope_map (old_id, new_id)
SELECT id, user_id || '~' || source || '-' || identity_id
FROM accounts;

UPDATE accounts
SET id = (SELECT new_id FROM account_id_scope_map WHERE old_id = accounts.id),
    status = 'reauth',
    status_detail = 'Account storage was upgraded; sign in again',
    disconnected_at = NULL;

UPDATE items
SET account_id = (SELECT new_id FROM account_id_scope_map WHERE old_id = items.account_id);

UPDATE rules
SET account_id = (SELECT new_id FROM account_id_scope_map WHERE old_id = rules.account_id);

DROP TABLE account_id_scope_map;

CREATE TRIGGER accounts_scoped_id_insert
BEFORE INSERT ON accounts
WHEN NEW.id <> NEW.user_id || '~' || NEW.source || '-' || NEW.identity_id
BEGIN
  SELECT RAISE(ABORT, 'account id must be user-scoped');
END;

CREATE TRIGGER accounts_scoped_id_update
BEFORE UPDATE OF id, user_id, source, identity_id ON accounts
WHEN NEW.id <> NEW.user_id || '~' || NEW.source || '-' || NEW.identity_id
BEGIN
  SELECT RAISE(ABORT, 'account id must be user-scoped');
END;
