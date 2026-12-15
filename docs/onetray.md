# onetray: the contract

onetray is each admitted person's separate tray. Unread notifications from every account they
connect land in their own list, labelled with where they came from, to be processed. It is not a
team platform: there is no sharing, no operator view into another person's items, no per-platform
trays, no trays for agents, and no delegation. The current deployment admits only the owner, who
acts where the notification lives: each item links back to its source, and the owner marks it done
on return.

This document is the contract the code keeps. Phase 1 implements it for Basecamp; later
sources (GitHub, Gmail, Slack) fill the same item, ledger and identity contracts.

## The hard line

onetray holds only grants each user made with their own account on each platform. It never holds
a company-level token, and it never reads or posts for anyone else.

- Every read first checks that the grant still resolves to that user's Access email and the
  Basecamp people recorded at sign-in (the identity check below). A grant that resolves to anyone
  else makes that account do nothing: no read, no item, no write, and a "sign in again" status on
  the Accounts page.
- An agent's seat (an email that user lists under "Agent seats" on the Accounts page, such as
  firstmate's Basecamp person) can never be connected. Items written by an agent seat are labelled
  "your agent".
- Tokens are sealed with AES-GCM under `TOKEN_KEY` and stored only in the account's own Durable
  Object. They never reach D1, logs, the screen or the API; status says "connected" or not.
- Each platform's OAuth app (client ID and secret) is entered once by the owner on the Accounts page;
  the secret is sealed under `TOKEN_KEY` before it reaches D1 and is never returned by the API.

## Setup without environment variables

The owner authenticates everything from the web app. Connecting a source never needs a Worker
secret, an environment variable or a deploy:

1. The only step outside onetray is one the platform makes unavoidable: registering an OAuth app
   with the platform. For Basecamp that is <https://launchpad.37signals.com/integrations> with the
   redirect URI `https://onetray.app/oauth/basecamp/callback` (the Accounts page shows it).
2. On the Accounts page the owner pastes the app's client ID and secret (stored in D1's
   `settings`, the secret sealed), and optionally the agent seats' emails.
3. "Connect Basecamp" runs the OAuth sign-in. Until step 2 is done the button is disabled and
   `/oauth/basecamp/start` answers 409. Once a Basecamp sign-in is connected, the Basecamp card
   names it instead of offering Connect; the account's own card offers "Sign in again" and
   "Disconnect", and a disconnected account offers "Connect again".

The Worker's own infrastructure secrets (`OWNER_EMAIL`, `ACCESS_AUD`, `TOKEN_KEY`) are set once at
deploy by whoever deploys; the owner never touches them. The Basecamp app is first-time setup:
once saved, the app cannot be replaced from onetray.

**User scoping in this version.** A request's verified Access email must resolve to a `users` row;
the owner row has the fixed id `owner` and is created from `OWNER_EMAIL` on first sign-in, while
unknown emails get 403. Every request read and write is scoped to that immutable user id. OAuth
state is bound to the user who started it; pollers and webhooks derive the user from the scoped
account id; cron sweeps every user's accounts and deferred items. The deployed Access policy still
admits only the owner, and there is no UI to add or remove users, so this stage admits nobody new.

- In phase 1 onetray writes nothing to Basecamp, with one exception the owner must ask for
  explicitly: registering per-project wake webhooks (see "Webhooks").

## Items

An item is one notification that reached one of the owner's own seats, one fetched new comment
or chat line a notification pointed at, or a visible handoff when a thread exceeds the read cap.
Every item carries:

| Field | Meaning |
| --- | --- |
| `source` | `basecamp` (later `github`, `gmail`, `slack`): shown as a mark on the row |
| `account_id`, `account_label` | the user-scoped connected sign-in (`<user_id>~<source>-<identity id>`), and the account it arrived on (a Basecamp account name) |
| `kind`, `kind_label` | what happened, in words: `mention` "mentioned you", `comment` "commented", `chat` "wrote in chat", `ping` "wrote in a Ping", `assignment` "assigned you", `completion` "completed", `checkin` "asked you (check-in)", and the notification kinds below |
| `author_*` | who: id, name, email, and `author_role`: `agent` (a listed agent seat), `client` (the source says they are outside the team), `team`, or `unknown` |
| `title`, `text`, `text_is_excerpt` | one line and text rendered as text, never HTML; comments and chat lines carry full text, while notification-level items carry Basecamp's excerpt and set `text_is_excerpt` |
| `url` | the deep link back to where it lives |
| `container_id`, `container_name` | the project (later a repo, a channel, a mail label) |
| `thread_key` | `<source>:<account>:<container>:<thread>`; used by "mute this thread" and by grouping |
| `created_at` | the source's time; the list is ordered by it, oldest first, never by arrival |
| `received_at` | when onetray stored it |
| `external_key` | unique per account: `comment:<id>`, `line:<id>`, or `reading:<notification id>:<activity stamp>` |
| `state`, `outcome` | `open`, `deferred` (with `defer_until`) or `processed` with `done`, `dismissed`, `muted` or `skipped` |
| `user_id` | the immutable owner of the row (`owner` for the current deployed owner); admitting another user needs a `users` row and Access policy, not a migration |

The screen shows one list with Open, Deferred and Processed, a source filter, and Load more
for older rows. Load more omits rows already on screen; if items change while paging, switching
views refreshes from the first page. The row shows the source mark, who, what, when and one line;
expanding it shows the text, with notification excerpts visibly marked, where it came from, and the verbs.

## Verbs and the ledger

The ledger is append-only: every event is a new line, nothing is edited or deleted, and an
item's outcome is its last line. Every line carries `user_id`, `item_id` and `at` (UTC).

| Verb | What it does | Ledger |
| --- | --- | --- |
| (arrival) | the item is stored | `received` |
| Open | opens `url` in a new tab; on return the row emphasizes Done | none (Open alone settles nothing) |
| Done | the owner handled it from the tray preview or at its source after Open | `done`, `via: tray` or `via: source` respectively (later `via: reply`) |
| Defer | hides it until a date; it reopens then | `deferred`, `until`; then `reopened`, `via: defer` |
| Drop | not for the owner, with an optional reason | `dismissed`, `reason` |
| Mute | from the item: this thread, this sender, or this project | `muted` with the `rule_id`; each open item the rule matches, and each later arrival it matches, gets `skipped` with the `rule_id` |
| Undo | back to Open | `reopened`, `via: undo`; undoing a mute also ends its rule (`unmuted`) and reopens the items that rule skipped whose last line is still that skip (`reopened`, `via: unmute`) |

Rules are made from an item only; there is no free-text rule editor. Keyboard: `j`/`k` move,
Enter expands, `o` opens, `d` done, `s` defer to tomorrow 9:00, `x` drop, `m` mute the thread,
`u` undo, and `1`/`2`/`3` switch views.

Reserved for later: `delegated` (hand an item to firstmate, pulled by a local poller with its
own token, never pushed into the home machine) and `grouped` / `ungrouped` (grouping).

## Reliability

| Guarantee | How |
| --- | --- |
| Catch-up within what is still unread | each account's poller keeps its cursors and reads on its own alarm; a webhook only moves the alarm sooner, and the cron re-arms a lost alarm. Basecamp exposes at most 100 unread notifications, and only unread ones are listed, so after a longer outage activity the owner already read in Basecamp is not listed |
| No duplicates | `items` is unique on `(account_id, external_key)`; a replayed read inserts nothing, and the poller is single-threaded per account |
| Order | listed by the source's `created_at`, never by arrival |
| Nothing fails silently | if an account pass fails while reading a seat, that seat's previous cursor state remains while seats already saved in the same pass stay advanced; the poller records the cause on the account (shown on the Accounts page, logged once per cause) and retries. A read that ran out of its request budget leaves the rest for the next read |
| Crash window | save, then advance: a read's items are written to D1 in one transaction before its cursors move in the poller's storage, so an eviction between the two replays the read and inserts nothing new. Disconnect stops future reads, but a D1 batch already committing may land once before the disconnect completes |

## Per-source identity check

| Source | Sign-in | Identity check on every read |
| --- | --- | --- |
| Basecamp (phase 1) | OAuth 2 at Launchpad; its identity email must equal the signed-in user's Access email | The user row and stored identity email are checked before every read and refresh; `GET /my/profile.json` per Basecamp account must return the person id recorded at sign-in; Launchpad's `GET /authorization.json` identity id and email are checked at sign-in, after every token refresh and hourly |
| GitHub (later) | OAuth App user token (only an OAuth App or classic PAT can read notifications) | `GET /user` login |
| Gmail (later) | Personal-mode OAuth client | `users.getProfile` `emailAddress` |
| Slack (later) | user token (`authed_user`) per workspace | `auth.test` user id equals `authed_user.id` |

A mismatch halts the account (status `reauth`): it reads nothing until the owner signs in again.
A refused access token (401) is refreshed once. Basecamp's `invalid_grant` response halts the
account for sign-in again; network, rate-limit and server failures keep the account retrying.
If two Basecamp sign-ins for the same identity finish at the same moment, the last committed
attempt owns both the poller grant and the Accounts row.

## The Basecamp source

Ported from basecamp-mate's designs (`docs/notifications.md`, `docs/records.md`,
`docs/relay-ledger.md`, `docs/safety-bounds.md`), behaviour not code, and translated to the
documented Basecamp 5 REST endpoints.

**One read** per Basecamp account in the grant, every 30 seconds, as the owner:
`GET /my/readings.json`, "the same data that powers the sidebar notifications in Basecamp"
(`unreads`, capped at 100 by Basecamp, and the first page of `reads`). Each unread notification
has a cursor: when it last became unread (`unread_at`), else when it changed.

- **Unread only.** Only notifications Basecamp lists under `unreads` (the Hey! menu's unread
  items) are listed, on the first read and every later one. Notifications under `reads` are the
  account's history and are never listed or followed into their threads: Basecamp keeps their
  `unread_at` after they are read, so membership in `unreads`, not that field, decides. A
  notification the owner reads in Basecamp before onetray reads it is not listed; when it turns
  unread again it is listed from its first unread entry.
- **Unchanged** notifications read nothing more.
- **A changed notification that points at a thread** (a comment or @mention, a Campfire, a
  Ping) runs one bounded read of that thread, and each fetched new comment or line becomes its own item. Each
  thread keeps its own cursor (the newest comment or line id read there). On a notification's first
  read, `readable_identifier` names its readable entry and `unread_count` extends the boundary to
  earlier unread entries, even when a sibling notification retains the thread cursor; later reads
  of that notification start at the saved thread cursor. A first read for a notification that names
  no entry starts at when it became unread (with
  basecamp-mate's 60-second slack). The owner's own comments
  and lines are read past and never listed.
- **Mentions.** A comment or line that @mentions the owner, or one a mention notification names,
  is a `mention`. A mention notification for a comment already listed lists it again under the
  same key, which upgrades the stored item to a mention instead of adding a second one.
- **Thread pages.** Comments are read oldest first for up to 20 pages; chat lines are read
  newest first for up to four pages, stopping at the saved cursor on later reads. If a capped
  comment read does not reach the notification's anchor, its historical prefix is not listed; the notification and
  a visible “more in this thread than onetray read - open in Basecamp” handoff are listed instead.
  Otherwise fetched entries become items and a capped read adds the same handoff. Entries omitted
  beyond the cap are read in Basecamp through that handoff, not delivered as separate tray items.
- **A notification about the recording itself** (an assignment, a completion, a new message, a
  check-in reminder) is one item when it becomes unread. Its text is Basecamp's `content_excerpt`, visibly marked as an excerpt, and its link opens
  the full recording in Basecamp.
- **An unread notification whose thread shows nothing new** (a removed comment) is still listed
  once as itself, so an unread notification is never lost.
- **Clear an earlier history import.** An earlier version could list read notifications from the
  account's history. While a connected account is polling, its card offers **Clear imported
  history** behind a confirmation step. Every Open item stored for that sign-in moves to
  Processed with a `dismissed` ledger line marked `via: clear-history`. Deferred and
  already-processed items stay as the owner set them, Undo still works, and nothing is written
  to Basecamp. The action can be run again later. It resets that sign-in's cursors, so its next
  unread-only sync reopens items that Basecamp currently lists as unread with `via: source`;
  an item matching an active mute rule stays Processed with a new `skipped` ledger line.
- **Ignored:** Basecamp's own notifications (`BoostReport`, `Bulletin`, `Onboarding`), boosts on
  the owner's own things, and bubble-ups (Basecamp's "bubble up later").
- **Failures:** a failed thread read keeps that notification's cursor, so the next read retries
  it while the notification is still unread; a failed readings read changes nothing.
- **Limits:** one sign-in may contain up to 10 Basecamp accounts. At that limit the OAuth
  callback and an hourly identity-check poll fit in one Workers Free invocation. Each webhook
  registration attempt stays within the per-call limit. Workers
  Paid's higher subrequest limit is the lever for raising the seat limit later. A poll budgets 40 Basecamp
  requests; notifications past that wait for the next read, 10 seconds later. The poller
  persists a round-robin seat resume point so a busy earlier seat cannot starve later seats.
  A 429 waits for `Retry-After`.
- **Snapshot boundary.** Basecamp returns at most 100 unread notifications. onetray catches up
  from what is still unread; activity the owner read in Basecamp meanwhile is not listed.
- **No writes.** onetray does not mark notifications read in Basecamp in phase 1: among unread
  notifications, the cursor decides what is new.

### Webhooks

Basecamp webhooks are per project, unsigned, and do not cover Campfire, so they are never a
source of items. On the owner's explicit request (Accounts, "Register wake webhooks"), onetray
registers one per project the owner can add webhooks to, pointing at
`/hooks/basecamp/<account id>/<random path segment>`. Registration is best-effort within each
call's request budget. The screen repeats calls while they add a webhook or newly classify a project
as refused, then stops if a call makes no progress with “N project(s) left without a wake webhook;
polling covers them.” Project-heavy grants may leave projects without wake webhooks, so this costs
latency rather than items. Projects
that answer 403 or 404 are reported as polling-only. Registered and refused project results are cached rather than
revalidated in phase 1, so a webhook deleted or disabled in Basecamp is not recreated by another
registration click. Disconnecting and connecting again clears that cache; the owner can then run
registration again. A delivery to the hook path only wakes the account's poller (at most one read
per 5 seconds); the payload is never read. Any other path answers 404. A missed or stale webhook
costs latency, never an item, because polling remains the source of truth.

## Storage

D1 (`migrations/0001_init.sql` through `0005_item_text_provenance.sql`):

- `users`: one immutable id and Access email per admitted user; ids never contain `~` because it
  separates the user from the rest of an account id, and the owner row is bootstrapped as `owner`.
- `accounts`: one row per connected sign-in, keyed as `<user_id>~<source>-<identity id>`, with
  its status (`ok`, `reauth`, `error`, `disconnected`), the cause in one line, the last good
  read, and the webhook path. No token.
- `items` and `ledger`: as above.
- `rules`: mute rules, made from an item, with `active` and `ended_at`.
- Grouping inputs, filled from the first item so grouping later needs no re-import: `links`
  (every URL in the text and the item's own link, normalised to host and path, plus references
  such as `owner/repo#123`, Basecamp recording ids and commit SHAs), `people` (author and later
  participants as `(source, id, name, email)`), `mail_ids` (for email's `Message-ID` chains),
  `identities` (the owner's map of one human across sources), `groups`, and `items.group_id`.
- `oauth_states`: one row per sign-in started, consumable only by the same user within 10 minutes.
- `settings` (`migrations/0002_settings.sql`): what each user enters on the Accounts page:
  `basecamp.client_id`, `basecamp.client_secret` (sealed, `sealed = 1`) and `agent_emails`.
- `migrations/0003_row_ownership.sql` adds and backfills `user_id` on the deployed grouping rows
  (`links`, `mail_ids`, `people`); `0004_scope_account_ids.sql` preserves existing rows while
  changing account ids to the user-scoped form and marks those accounts for sign-in again. Because
  D1 cannot rename a Durable Object, 0004 is safe only before any account was connected under an
  unscoped id; that prerequisite holds for the one deployment;
  `0005_item_text_provenance.sql` records whether stored item text is an excerpt and marks existing
  `reading:*` notification rows as excerpts.

The poller's Durable Object storage (one per sign-in, named by the user-scoped account id): the sealed
grant, the seats (each Basecamp account with that user's person id there), the notification cursors
and thread cursors per seat, the round-robin seat resume point, and each project's registered
webhook id or polling-only classification. If the account's user row is removed, the poller halts
before refreshing or reading again.

## Hosting

One Worker at `onetray.app`: static assets for the screen; `/api/*` (the tray), `/oauth/*`
(sign-in) and `/hooks/*` (wake-ups) run the Worker first. D1 holds the rows; the `AccountPoller`
Durable Object (SQLite-backed) is each account's poller; a cron every 5 minutes re-arms lost
alarms and reopens deferred items whose date came. If a disconnect is interrupted after the poller
forgets its grant but before D1 records it, the Accounts page or next cron sweep settles the account
as disconnected.

Cloudflare Access protects the site; the Worker also verifies the Access JWT itself (RS256
against the team's keys, issuer, audience, expiry) and requires its email to belong to a row in
`users`; the owner's row is created from `OWNER_EMAIL` the first time it signs in, and no email is
ever rewritten. With `ACCESS_AUD` or `OWNER_EMAIL` unset, every signed-in path answers 403.
`/hooks/*` must bypass Access (Basecamp cannot sign in) and is checked by its random path
segment. Writes to `/api/*` must be JSON and same-origin.

Deployment and the owner's one-time steps: [deploy.md](deploy.md).
