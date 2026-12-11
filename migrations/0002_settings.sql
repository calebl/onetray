-- Settings the owner enters on the Accounts page, so connecting an account needs no Worker secret
-- or environment variable from them. A secret value (an OAuth app's client secret) is sealed with
-- TOKEN_KEY before it is stored ("v1.<iv>.<ciphertext>", sealed = 1) and never leaves the Worker again.
CREATE TABLE settings (
  user_id     TEXT NOT NULL REFERENCES users(id),
  key         TEXT NOT NULL,      -- 'basecamp.client_id' | 'basecamp.client_secret' | 'agent_emails'
  value       TEXT NOT NULL,
  sealed      INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);
