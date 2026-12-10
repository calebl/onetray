PRAGMA defer_foreign_keys = ON;

CREATE TABLE accounts_scoped (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id),
  source          TEXT NOT NULL,
  identity_id     TEXT NOT NULL,
  identity_name   TEXT,
  identity_email  TEXT,
  label           TEXT NOT NULL,
  status          TEXT NOT NULL,
  status_detail   TEXT,
  last_ok_at      TEXT,
  last_error_at   TEXT,
  connected_at    TEXT NOT NULL,
  disconnected_at TEXT,
  hook_path       TEXT,
  UNIQUE (user_id, source, identity_id),
  CHECK (id = user_id || '~' || source || '-' || identity_id)
);

DROP TABLE accounts;
ALTER TABLE accounts_scoped RENAME TO accounts;
