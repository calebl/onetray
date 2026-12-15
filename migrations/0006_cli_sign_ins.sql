-- Command-line sign-ins and the event stream (docs/onetray.md "Command-line sign-ins").
-- A terminal signs in with a device login the user approves on /device, then holds a short-lived access
-- token and a rotating refresh token (the OAuth shape) that read only that user's stream. Only hashes of the
-- device code and of every token are stored: a D1 export holds nothing that signs in.

-- One command-line sign-in: what Accounts lists and Revoke ends. Its tokens are in api_token_hashes.
CREATE TABLE api_tokens (
  id                  TEXT PRIMARY KEY,                     -- 'tok_' + 24 hex digits: names the sign-in on Accounts; not a secret
  user_id             TEXT NOT NULL REFERENCES users(id),   -- whose stream it reads
  approved_by         TEXT NOT NULL REFERENCES users(id),   -- who approved it on /device (the same user today)
  label               TEXT NOT NULL,                        -- what the terminal called itself, e.g. its hostname
  scopes              TEXT NOT NULL,                        -- 'read'
  created_at          TEXT NOT NULL,
  last_used_at        TEXT,                                 -- updated at most once a minute
  refresh_expires_at  TEXT NOT NULL,                        -- when its current refresh token expires unused; renewed on each refresh
  revoked_at          TEXT                                  -- set by Revoke, by logout, or by a replayed refresh token
);
CREATE INDEX api_tokens_user ON api_tokens (user_id, created_at);

-- Every access and refresh token a sign-in was given, by SHA-256 (hex); the tokens themselves are never stored.
-- A refresh token is consumed when it is used (used_at, replaced_by) and kept until it expires, so a second
-- use of it is recognised as a replay.
CREATE TABLE api_token_hashes (
  hash         TEXT PRIMARY KEY,
  token_id     TEXT NOT NULL REFERENCES api_tokens(id),
  user_id      TEXT NOT NULL REFERENCES users(id),
  kind         TEXT NOT NULL,                         -- 'access' | 'refresh'
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  used_at      TEXT,                                  -- refresh: when it was exchanged
  replaced_by  TEXT                                   -- refresh: the hash of the refresh token issued in its place
);
CREATE INDEX api_token_hashes_token ON api_token_hashes (token_id);
CREATE INDEX api_token_hashes_expiry ON api_token_hashes (expires_at);

-- One device login in progress: short-lived, consumed when the terminal collects its token.
CREATE TABLE device_codes (
  device_hash     TEXT PRIMARY KEY,                   -- SHA-256 (hex) of the device code only the terminal holds
  user_code       TEXT NOT NULL UNIQUE,               -- the code the user types on /device, stored without its dash
  label           TEXT NOT NULL,
  requested_from  TEXT,                               -- the terminal's address, shown on /device
  status          TEXT NOT NULL DEFAULT 'pending',    -- 'pending' | 'approved' | 'denied'
  user_id         TEXT REFERENCES users(id),          -- who approved or denied it; the token is theirs
  created_at      TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  last_polled_at  TEXT,
  decided_at      TEXT
);

-- How far each of a user's consumers (a terminal, a home) has acknowledged the stream.
CREATE TABLE consumers (
  user_id        TEXT NOT NULL REFERENCES users(id),
  name           TEXT NOT NULL,
  acked_through  INTEGER NOT NULL DEFAULT 0,          -- a ledger id: everything up to it was delivered
  created_at     TEXT NOT NULL,
  last_seen_at   TEXT NOT NULL,
  PRIMARY KEY (user_id, name)
);

-- The stream reads one user's ledger in id order.
CREATE INDEX ledger_user_id ON ledger (user_id, id);

-- A mute rule that skips an arrival now names its rule on the `received` line as well, so the stream can
-- leave that arrival out from facts fixed when it was written. Earlier skipped arrivals wrote their
-- `skipped` line in the same transaction, right after `received`, with the same time.
UPDATE ledger
SET rule_id = (
  SELECT s.rule_id FROM ledger s
  WHERE s.id = ledger.id + 1 AND s.item_id = ledger.item_id AND s.event = 'skipped' AND s.at = ledger.at
)
WHERE event = 'received' AND rule_id IS NULL AND EXISTS (
  SELECT 1 FROM ledger s
  WHERE s.id = ledger.id + 1 AND s.item_id = ledger.item_id AND s.event = 'skipped' AND s.at = ledger.at AND s.rule_id IS NOT NULL
);
