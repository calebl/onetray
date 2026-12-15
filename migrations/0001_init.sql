-- onetray storage, phase 1. The contract is docs/onetray.md ("Storage").
-- Every row that belongs to a person carries user_id, set to the owner's for everything today,
-- so a second user later is a row and an Access policy, not a migration.

CREATE TABLE users (
  id          TEXT PRIMARY KEY,           -- 'owner' today
  email       TEXT NOT NULL UNIQUE,       -- the Access identity that signs in as this user
  created_at  TEXT NOT NULL
);

-- One connected sign-in: one OAuth grant the user made with their own account on one source.
-- Its poller is the Durable Object named by id. Tokens never live here (they are encrypted in
-- the Durable Object's own storage); this row only says whether the account is connected.
CREATE TABLE accounts (
  id              TEXT PRIMARY KEY,       -- '<source>-<identity id>', e.g. 'basecamp-9999999'
  user_id         TEXT NOT NULL REFERENCES users(id),
  source          TEXT NOT NULL,          -- 'basecamp' (later 'github', 'gmail', 'slack')
  identity_id     TEXT NOT NULL,          -- the source's id for the person who signed in
  identity_name   TEXT,
  identity_email  TEXT,
  label           TEXT NOT NULL,          -- shown on every item: a Basecamp account name, a login, a mailbox
  status          TEXT NOT NULL,          -- 'ok' | 'reauth' | 'error' | 'disconnected'
  status_detail   TEXT,                   -- one line, never a token value
  last_ok_at      TEXT,                   -- the last good read
  last_error_at   TEXT,
  connected_at    TEXT NOT NULL,
  disconnected_at TEXT,
  hook_path       TEXT,                   -- random path segment of /hooks/<source>/<id>/<hook_path>
  UNIQUE (user_id, source, identity_id)
);

-- One item: one notification, or one new comment or line a notification pointed at, that reached
-- one of the user's own seats. external_key is unique per account, so a replayed read inserts nothing.
CREATE TABLE items (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         TEXT NOT NULL REFERENCES users(id),
  account_id      TEXT NOT NULL REFERENCES accounts(id),
  source          TEXT NOT NULL,
  account_label   TEXT NOT NULL,          -- the sub-account it arrived on (a Basecamp account name)
  external_key    TEXT NOT NULL,          -- e.g. 'comment:123', 'line:456', 'reading:789:2026-12-10T10:00:00Z'
  kind            TEXT NOT NULL,          -- 'mention', 'comment', 'chat', 'ping', 'assignment', ...
  kind_label      TEXT NOT NULL,          -- words: 'mentioned you', 'commented', 'assigned you', ...
  author_id       TEXT,
  author_name     TEXT,
  author_email    TEXT,
  author_role     TEXT,                   -- 'agent' (a seat named in AGENT_EMAILS), 'client', 'team', 'unknown'
  title           TEXT NOT NULL,          -- one line
  text            TEXT NOT NULL,          -- the full text, rendered as text, never HTML
  url             TEXT,                   -- the deep link back to where it lives
  container_id    TEXT,                   -- the project / bucket (later a repo, a channel, a mail label)
  container_name  TEXT,
  thread_key      TEXT NOT NULL,          -- 'basecamp:<account>:<bucket>:<recording>'
  created_at      TEXT NOT NULL,          -- the source's time, ISO UTC; the list is ordered by it
  received_at     TEXT NOT NULL,          -- onetray's time
  state           TEXT NOT NULL DEFAULT 'open',   -- 'open' | 'deferred' | 'processed'
  outcome         TEXT,                   -- for 'processed': 'done' | 'dismissed' | 'muted' | 'skipped'
  defer_until     TEXT,
  processed_at    TEXT,
  group_id        INTEGER,                -- grouping (later phase); null today
  UNIQUE (account_id, external_key)
);
CREATE INDEX items_tray ON items (user_id, state, created_at);
CREATE INDEX items_thread ON items (user_id, thread_key);

-- Append-only: every arrival, outcome, upgrade and reopening is a new line, never an edit.
CREATE TABLE ledger (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT NOT NULL REFERENCES users(id),
  item_id    INTEGER REFERENCES items(id),
  event      TEXT NOT NULL,   -- 'received' | 'upgraded' | 'done' | 'deferred' | 'dismissed' | 'muted' | 'skipped' | 'reopened' | 'unmuted'
  via        TEXT,            -- done: 'tray' | 'source' | later 'reply'; reopened: 'undo' | 'defer' | 'source' | 'unmute'
  until      TEXT,            -- deferred
  reason     TEXT,            -- dismissed, skipped
  rule_id    INTEGER,         -- muted, skipped, unmuted
  at         TEXT NOT NULL
);
CREATE INDEX ledger_item ON ledger (item_id, id);

-- Mute rules, made only from an item: this thread, this sender, this container.
CREATE TABLE rules (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL REFERENCES users(id),
  account_id  TEXT NOT NULL REFERENCES accounts(id),
  source      TEXT NOT NULL,
  scope       TEXT NOT NULL,  -- 'thread' | 'sender' | 'container'
  value       TEXT NOT NULL,  -- the thread_key, the author_id, the container_id
  label       TEXT NOT NULL,  -- what the screen shows: 'thread "Launch plan"', 'Jane Doe', 'project Acme'
  item_id     INTEGER REFERENCES items(id),   -- the item it was made from
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  ended_at    TEXT
);
CREATE INDEX rules_active ON rules (user_id, account_id, active);

-- Grouping inputs, filled from the first item so grouping needs no re-import.
CREATE TABLE links (
  item_id  INTEGER NOT NULL REFERENCES items(id),
  kind     TEXT NOT NULL,     -- 'url' | 'github-ref' | 'basecamp-recording' | 'sha'
  value    TEXT NOT NULL,     -- normalised: lower-case host + path without query or fragment; 'owner/repo#123'
  UNIQUE (item_id, kind, value)
);
CREATE INDEX links_value ON links (value);

CREATE TABLE mail_ids (
  item_id  INTEGER NOT NULL REFERENCES items(id),
  header   TEXT NOT NULL,     -- 'Message-ID' | 'In-Reply-To' | 'References'
  value    TEXT NOT NULL,
  UNIQUE (item_id, header, value)
);
CREATE INDEX mail_ids_value ON mail_ids (value);

CREATE TABLE people (
  item_id    INTEGER NOT NULL REFERENCES items(id),
  role       TEXT NOT NULL,   -- 'author' | 'participant'
  source     TEXT NOT NULL,
  person_id  TEXT NOT NULL,
  name       TEXT,
  email      TEXT,
  UNIQUE (item_id, role, source, person_id)
);
CREATE INDEX people_person ON people (source, person_id);

-- The user's map of one human across sources; seeded later, editable.
CREATE TABLE identities (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL REFERENCES users(id),
  human       TEXT NOT NULL,  -- the user's own name for the person
  source      TEXT NOT NULL,
  external_id TEXT,
  email       TEXT,
  UNIQUE (user_id, source, external_id)
);

CREATE TABLE groups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL REFERENCES users(id),
  title       TEXT,
  reason      TEXT,           -- why the items are one thing ('shared link', a judge's sentence)
  created_at  TEXT NOT NULL
);

-- Short-lived OAuth state: one row per sign-in started, consumed by the callback.
CREATE TABLE oauth_states (
  state       TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  source      TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
