# onetray: the contract

onetray is each admitted person's separate tray. Unread notifications from every account they
connect land in their own list, labelled with where they came from, to be processed. It is not a
team platform: there is no sharing, no operator view into another person's items, no per-platform
trays, no trays for agents, and no delegation. The current deployment admits only the owner, who
acts where the notification lives: each item links back to its source, and the owner marks it done
on return.

This document is the contract the code keeps. Basecamp and GitHub implement it; later
sources (Gmail, Slack) fill the same item, ledger and identity contracts.

## The hard line

onetray holds only grants each user made with their own account on each platform. It never holds
a company-level token, and it never reads or posts for anyone else.

- Every read first checks that the grant still resolves to that user's Access email and the
  identity recorded at sign-in: the Basecamp people, or the GitHub user id (the identity check
  below). A grant that resolves to anyone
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
   redirect URI `https://onetray.app/oauth/basecamp/callback`; for GitHub it is an OAuth App at
   <https://github.com/settings/applications/new> with the authorization callback URL
   `https://onetray.app/oauth/github/callback` (the Accounts page shows each).
2. On the Accounts page the owner pastes each app's client ID and secret (stored in D1's
   `settings`, the secret sealed), and optionally the agent seats' emails.
3. "Connect Basecamp" or "Connect GitHub" runs that platform's OAuth sign-in. Until step 2 is
   done for it the button is disabled and `/oauth/<source>/start` answers 409. Once a sign-in is
   connected, that platform's card names it instead of offering Connect; the account's own card
   offers "Sign in again" and "Disconnect", and a disconnected account offers "Connect again".

The Worker's own infrastructure secrets (`OWNER_EMAIL`, `ACCESS_AUD`, `TOKEN_KEY`) are set once at
deploy by whoever deploys; the owner never touches them. Each platform's app is first-time setup:
once saved, the app cannot be replaced from onetray.

**User scoping in this version.** A request's verified Access email must resolve to a `users` row;
the owner row has the fixed id `owner` and is created from `OWNER_EMAIL` on first sign-in, while
unknown emails get 403. Every request read and write is scoped to that immutable user id. OAuth
state is bound to the user who started it; pollers and webhooks derive the user from the scoped
account id; cron sweeps every user's accounts and deferred items. The deployed Access policy still
admits only the owner, and there is no UI to add or remove users, so this stage admits nobody new.

- In phase 1 onetray writes nothing to Basecamp, with one exception the owner must ask for
  explicitly: registering per-project wake webhooks (see "Webhooks"). It writes nothing to
  GitHub at all.

## Items

An item is one notification that reached one of the owner's own seats, one fetched new comment
or chat line a notification pointed at, one unread GitHub thread activity, or a visible handoff
when a thread or a read exceeds its cap. Every item carries:

| Field | Meaning |
| --- | --- |
| `source` | `basecamp` or `github` (later `gmail`, `slack`): shown as a mark on the row |
| `account_id`, `account_label` | the user-scoped connected sign-in (`<user_id>~<source>-<identity id>`), and the account it arrived on (a Basecamp account name, or the GitHub login) |
| `kind`, `kind_label` | what happened, in words: `mention` "mentioned you", `comment` "commented", `chat` "wrote in chat", `ping` "wrote in a Ping", `assignment` "assigned you", `completion` "completed", `checkin` "asked you (check-in)", and the notification kinds below |
| `author_*` | who: id, name, email, and `author_role`: `agent` (a listed agent seat), `client` (the source says they are outside the team), `team`, or `unknown` |
| `title`, `text`, `text_is_excerpt` | one line and text rendered as text, never HTML; comments and chat lines carry full text, while notification-level items (every GitHub item) carry an excerpt and set `text_is_excerpt` |
| `text_purged_at` | when the words were removed (see "How long the words are kept"); null while the item still has them |
| `url` | the deep link back to where it lives |
| `container_id`, `container_name` | the project, or the GitHub repository's `owner/repo` (later a channel, a mail label) |
| `thread_key` | `<source>:<account>:<container>:<thread>`; used by "mute this thread" and by grouping |
| `created_at` | the source's time; the list is ordered by it, oldest first, never by arrival |
| `received_at` | when onetray stored it |
| `external_key` | unique per account: `comment:<id>`, `line:<id>`, or `reading:<notification id>:<activity stamp>` for Basecamp; `thread:<thread id>:<updated_at>` (or `overflow:<updated_at>:<thread id>` for the read-cap handoff) for GitHub |
| `state`, `outcome` | `open`, `deferred` (with `defer_until`) or `processed` with `done`, `dismissed`, `muted` or `skipped` |
| `user_id` | the immutable owner of the row (`owner` for the current deployed owner); admitting another user needs a `users` row and Access policy, not a migration |

The screen shows one list with Open, Deferred and Processed, a source filter, and Load more
for older rows. Load more omits rows already on screen; if items change while paging, switching
views refreshes from the first page. The row shows the source mark, who, what, when and one line;
expanding it shows the text, with notification excerpts visibly marked, where it came from, and the verbs.
An item whose words were removed shows its title and its link, with one line saying its words were removed.

### How long the words are kept

An item keeps its `text` only while it is Open or Deferred and for 14 days after it is processed
(`TEXT_RETENTION_DAYS` in `src/db.ts`); this holds for every source. The pass on the 5-minute cron then sets
`text` to an empty string and stamps `text_purged_at` on each item processed more than 14 days ago, and
deletes the `links` rows drawn from the words, keeping the item's own link and the references it yields.
Items already processed are covered too, a bounded number per run, the rest on the following runs. Titles, authors, containers, the ledger and mute rules are left alone.

- Undo within the 14 days keeps the words. After they are removed, Undo reopens the item without them,
  and the 14 days start again only when it is processed again.
- An item its source reopens after its words were removed, including after Clear imported history, gets
  its words back from that read, and its links with them. A reopen that lands in a mute rule stays blank.
- This is a limit on what onetray keeps, not a wipe: D1 Time Travel keeps earlier database states for
  7 days on the Workers Free plan this deployment uses (30 days on Workers Paid), so a removed text can be read from a restore point for that long.

## Verbs and the ledger

The ledger is append-only: every event is a new line, nothing is edited or deleted, and an
item's outcome is its last outcome line (every line except `upgraded`). Every line carries
`user_id`, `item_id` and `at` (UTC). The ledger is also the command-line event stream (see
"Command-line sign-ins").

| Verb | What it does | Ledger |
| --- | --- | --- |
| (arrival) | the item is stored | `received`; for an arrival a mute rule skips, it carries that `rule_id` |
| (upgrade) | a later notification calls a stored comment a mention, and the item becomes a mention; its state does not change | `upgraded`, with the `rule_id` of an active mute rule that matches the item, if any |
| Open | opens `url` in a new tab; on return the row emphasizes Done | none (Open alone settles nothing) |
| Done | the owner handled it from the tray preview or at its source after Open | `done`, `via: tray` or `via: source` respectively (later `via: reply`) |
| Defer | hides it until a date; it reopens then | `deferred`, `until`; then `reopened`, `via: defer` |
| Drop | not for the owner, with an optional reason | `dismissed`, `reason` |
| Mute | from the item: this thread, this sender, or this project | `muted` with the `rule_id`; each open item the rule matches, and each later arrival it matches, gets `skipped` with the `rule_id` |
| Undo | back to Open | `reopened`, `via: undo`; undoing a mute also ends its rule (`unmuted`) and reopens the items that rule skipped whose last line is still that skip (`reopened`, `via: unmute`) |

Rules are made from an item only; there is no free-text rule editor. Keyboard: `j`/`k` move,
Enter expands, `o` opens, `d` done, `s` defer to tomorrow 9:00, `x` drop, `m` mute the thread,
`u` undo, and `1`/`2`/`3` switch views.

Reserved for later: `grouped` / `ungrouped` (grouping). There is no delegate verb: a local
program follows a user's new items with its own token, pulled and never pushed into the home
machine (see "Command-line sign-ins").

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
| GitHub | OAuth App user token (only an OAuth App or classic PAT can read notifications) with exactly the `notifications` and `user:email` scopes; one of the GitHub account's verified emails (`GET /user/emails`) must equal the signed-in user's Access email, and the GitHub user id is pinned | The user row and the stored identity email are checked before every read; `GET /user` must return the pinned user id, checked at sign-in and hourly. The token does not expire, so there is no refresh: a 401 halts the account |
| Gmail (later) | Personal-mode OAuth client | `users.getProfile` `emailAddress` |
| Slack (later) | user token (`authed_user`) per workspace | `auth.test` user id equals `authed_user.id` |

A mismatch halts the account (status `reauth`): it reads nothing until the owner signs in again.
A refused Basecamp access token (401) is refreshed once. Basecamp's `invalid_grant` response halts the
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
  same key, which upgrades the stored item to a mention instead of adding a second one, and
  writes an `upgraded` ledger line so the event stream carries the change.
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

## The GitHub source

GitHub's notification inbox is a per-user unread list, so the GitHub source mirrors it read-only.

**Sign-in.** The owner's own GitHub OAuth App (entered on Accounts) asks for exactly the
`notifications` and `user:email` scopes, nothing more: a grant with any other set of scopes is
refused and nothing is stored. One of the GitHub account's verified emails must be the signed-in
user's Access email; the GitHub user id is then pinned, the account id is
`<user_id>~github-<user id>`, and the account is labelled with the login. Comment authors and
bodies (which need the `repo` scope in private repositories) are not read.

**One read**, as the owner: `GET /notifications` with `all=false`, which lists only unread
threads, newest activity first, 50 to a page.

- **Unread only, as GitHub shows them.** Every unread notification is listed, whatever its
  reason (use Mute for noise). Read notifications are never listed.
- **One item per unread thread activity**, keyed `thread:<thread id>:<updated_at>`. A thread
  that gets new activity, including one the owner read on GitHub and that turned unread again, is
  a new item; a replayed list adds nothing.
- **Kind** comes from the notification's `reason`: `mention` "mentioned you", `team_mention`
  "mentioned your team", `review_requested` "requested your review", `assign` "assigned you",
  `author`, `comment`, `state_change`, `manual` and `subscribed` (activity on a thread you opened,
  commented on, changed, subscribed to or watch), `ci_activity`, `invitation`,
  `security_alert` and the rest; an unknown reason is `notification` "notified you".
- **Text** is the subject's title with its type and reason, marked as an excerpt. The author is
  not known from the notification, so "mute this sender" is not offered for GitHub items.
- **Link.** GitHub gives no web URL, so onetray builds one from `subject.url`:
  `api.github.com/repos/o/r/pulls/12` opens `github.com/o/r/pull/12`, `issues/12` opens
  `issues/12` and `commits/<sha>` opens `commit/<sha>`; when `latest_comment_url` names a
  comment on that issue or pull request, the link jumps to it. A subject with no such URL opens the
  repository's discussions, actions, security or releases page, and with no repository GitHub's
  inbox. Links never leave github.com.
- **Container** is the repository's `owner/repo`; the **thread key** is
  `github:<login>:<owner/repo>:<thread id>`, with the login recorded at sign-in.
- **Polling.** The first page is sent with both saved validators, `If-Modified-Since`
  (`Last-Modified`) and `If-None-Match` (`ETag`). An unchanged inbox can answer 304, reads nothing
  more and does not count against GitHub's rate limit.
  A read waits at least `X-Poll-Interval` seconds after the last one, and never less than 30
  seconds; "Read now", a wake-up or the cron's repair that comes sooner makes no request and only
  re-arms the alarm. GitHub has no webhook for notifications, so polling is the only path.
- **Read cap.** The first sync lists at most the newest 100 unread threads: past that, a visible
  “More unread on GitHub” handoff links to GitHub's inbox, and threads older than the handoff are
  never listed later. Later changed polls read every activity at or after the saved `updated_at`;
  replaying that whole second prevents thread ids from being mistaken for activity order, and item
  keys deduplicate what was already stored. A small steady-state change takes one request; a larger
  burst follows pages within the read's request budget, persists its timestamp boundary, and resumes
  the same snapshot on later polls until every newer thread has arrived.
- **Snapshot boundary.** Like Basecamp, activity the owner reads on GitHub before onetray polls is
  never listed, and an item already in the tray stays open when its thread is read on GitHub.
- **Clear imported history** works as it does for Basecamp: it moves the sign-in's Open items to
  Processed and resets its cursor, so the next read lists what is unread now (still no sooner than
  GitHub's poll interval).
- **Failures.** A 401 halts the account for sign-in again. A rate limit (429, or 403 with no
  requests left) waits for `Retry-After` or the limit's reset; other failures retry after a minute.
  A failed read changes no cursor.
- **No writes.** onetray never marks a thread read or done, never subscribes or unsubscribes, and
  never calls anything but `GET` on `api.github.com` with the owner's token.

## Command-line sign-ins

A terminal (the onetray command-line tool, in its own repository) signs in as one onetray user
and follows that user's new items. Every connection is opened by the terminal; onetray never
calls in, and the home machine needs no open port. Pulling by cursor is the transport; a wake
hint is a later addition and will only ever say "read now".

**Device login** (the shape of RFC 8628's device authorization grant):

1. The terminal calls `POST /cli/v1/device` with `{"label": "<hostname and purpose>"}`. It gets a
   `device_code` (32 random bytes; only the terminal holds it), a `user_code` such as `KQJM-TZPB`
   (8 consonants), `verification_uri` (`https://onetray.app/device`), `expires_in` (600 seconds)
   and `interval` (5 seconds).
2. The user opens `/device` (behind Access, like the app), types the code, and sees the terminal's
   label, its address, when it started, and that it signs in as them, read only. Approve or Deny.
   Only the signed-in user approves, always for themselves; a decision must come from that page's
   own origin.
3. The terminal polls `POST /cli/v1/device/token` with `{"device_code": "..."}`. Until a decision
   it gets 400 `authorization_pending` (or `slow_down` when it polls faster than the interval).
   Once approved it gets its first tokens once, in the OAuth token response shape:
   `{"access_token": "ot_…", "token_type": "Bearer", "expires_in": 3600, "refresh_token":
   "otr_…", "refresh_token_expires_in": 2592000, "scope": "read", "token_id", "user": {"id",
   "email"}}`. The sign-in is made and the device code consumed in the same transaction. A denied
   login answers `access_denied`, an expired one `expired_token`, and an unknown or already
   collected one `invalid_grant`.

**The tokens.** A sign-in belongs to the user who approved it and reads only that user's rows. It
holds two kinds of token, each a prefix plus 32 random bytes (base64url):

- An **access token** (`ot_…`) lasts one hour. Every `/cli/v1/*` request other than the device
  login and the refresh exchange sends it as `Authorization: Bearer <access token>`. An expired,
  unknown or revoked one, a refresh token, or one whose user row is gone answers 401
  `{"error": "invalid_token", "error_description"}` with a matching `WWW-Authenticate` header;
  the description says whether to refresh or sign in again.
- A **refresh token** (`otr_…`) lasts 30 days unused. `POST /cli/v1/token` with
  `{"grant_type": "refresh_token", "refresh_token": "otr_…"}` answers the same token response
  with a new access token and a new refresh token (30 days again), and consumes the old refresh
  token in the same transaction. An access token already issued keeps working until its hour ends.
  An unknown, expired or revoked refresh token answers 400 `invalid_grant`; any other grant type
  answers `unsupported_grant_type`.
- **Replay.** A consumed refresh token presented again (by a second process, or by someone who
  copied it) revokes the whole sign-in and answers `invalid_grant`: every access and refresh token
  of that sign-in is refused from then on, and the terminal must sign in again. Two refreshes
  racing with one refresh token issue at most one new pair, and also revoke the sign-in. A terminal
  should therefore refresh from one process at a time per sign-in.

D1 keeps only SHA-256 hashes of tokens and of device codes, so a D1 export holds nothing that
signs in. A consumed refresh token's hash is kept until it would have expired, to recognise a
replay; expired hashes are deleted during later device-login starts and refresh exchanges. A
sign-in's only scope is `read`: the stream, acknowledgements, `whoami` and logout. It never reaches
settings, accounts, users, other sign-ins or the website's `/api`, which stay behind Access. Use
is recorded (`last_used_at`) at most once a minute.

**Revocation** ends the whole sign-in, refresh tokens included, from its next request: Accounts
lists "Command-line sign-ins" (label, when made, last used, when it ends if unused) with Revoke,
and `POST /cli/v1/logout` revokes the calling sign-in. A sign-in unused for 30 days ends on its
own and leaves the list. Removing a user removes their sign-ins with their rows.

**The stream.** `GET /cli/v1/events?after=<cursor>&limit=<1-200, default 50>` returns the user's
events after the cursor, oldest first: `{"events": [{"seq", "event", "via", "at", "item"}],
"head", "next", "has_more", "kept_after"}`.

- An event is a ledger line that brings an item to the user's attention: `received`, `upgraded`,
  or `reopened` with `via: source`. A line a mute rule covers names that rule and is never
  streamed, and the user's own verbs are never streamed. Which lines are events is fixed when each
  line is written, so a replayed range selects the same ledger events. `item` is the item as it is
  now, including its stored text, `text_is_excerpt` provenance and `text_purged_at`. An item processed more than
  14 days ago arrives with `text` empty and `text_purged_at` set.
- The cursor is the ledger id (`seq`). D1 commits one write at a time, so ids appear in order: a
  reader that sees line N has seen every line before it. Each read stops at the user's newest
  ledger line at that moment (`head`). `next` is where the following read starts: the last
  event's `seq` when `has_more`, otherwise `head`, so an idle read skips lines it does not stream.
- `after` is required: `0` reads everything the stream keeps, and `head` (from `whoami`) starts
  from now, delivering no history. A cursor past the user's `head` answers 400.
- Nothing is lost and nothing doubled when the terminal saves its cursor only after its sink
  accepts an event: a crash before the save replays from the saved cursor, and the sink
  deduplicates by a request id made from the event's `seq`.
- **A gap is never silent.** If the stream is ever trimmed, `kept_after` is the ledger id it is
  trimmed through, and a cursor before it answers 410 with `kept_after` and `head`; the terminal
  resumes after `kept_after` only when told to, accepting the gap. Nothing trims in this version,
  so `kept_after` is 0 (the per-user `settings` key `stream.trimmed_through`, absent).

**Acknowledgements.** `POST /cli/v1/ack {"consumer": "<name>", "through": <seq>}` records how far
one named consumer (a terminal, a home) delivered. Names are 1 to 64 characters, starting with a
letter or digit and then using letters, digits, dots, dashes or underscores. The cursor only moves
forward, and `through` may not pass the user's `head`. A user keeps at most 20 consumers;
acknowledging a new name beyond that is refused. `GET /cli/v1/whoami` returns the user, the sign-in
(id, label, scopes, `created_at`, and the access token's `expires_at`), `head` and each consumer's `acked_through`, so a fresh install
of a consumer can resume where it left off. Accounts shows each consumer's cursor, how many
events wait past it, and when it was last seen.

**Request limits.** `/cli/*` sits outside Access, so every request is limited by client address
before any D1 work (120 a minute), and starting a device login has its own tighter limit (10 a
minute). Endpoints with JSON bodies require `Content-Type: application/json` and limit those
bodies to 1024 bytes. Over a rate limit: 429 with `Retry-After: 60`; over the body limit: 413.

## Storage

D1 (`migrations/0001_init.sql` through `0007_item_text_purged_at.sql`):

- `users`: one immutable id and Access email per admitted user; ids never contain `~` because it
  separates the user from the rest of an account id, and the owner row is bootstrapped as `owner`.
- `accounts`: one row per connected sign-in, keyed as `<user_id>~<source>-<identity id>`, with
  its status (`ok`, `reauth`, `error`, `disconnected`), the cause in one line, the last good
  read, and the webhook path. No token.
- `items` and `ledger`: as above; an item's `text` is blanked 14 days after it is processed ("How long the words are kept"), while the ledger keeps its lines.
- `rules`: mute rules, made from an item, with `active` and `ended_at`.
- Grouping inputs, filled from the first item so grouping later needs no re-import: `links`
  (every URL in the text and the item's own link, normalised to host and path, plus references
  such as `owner/repo#123`, Basecamp recording ids and commit SHAs), `people` (author and later
  participants as `(source, id, name, email)`), `mail_ids` (for email's `Message-ID` chains),
  `identities` (the owner's map of one human across sources), `groups`, and `items.group_id`.
- `oauth_states`: one row per sign-in started, consumable only by the same user within 10 minutes.
- `settings` (`migrations/0002_settings.sql`): what each user enters on the Accounts page:
  `basecamp.client_id`, `basecamp.client_secret`, `github.client_id`, `github.client_secret`
  (secrets sealed, `sealed = 1`) and `agent_emails`. The GitHub source needed no migration.
- `migrations/0003_row_ownership.sql` adds and backfills `user_id` on the deployed grouping rows
  (`links`, `mail_ids`, `people`); `0004_scope_account_ids.sql` preserves existing rows while
  changing account ids to the user-scoped form and marks those accounts for sign-in again. Because
  D1 cannot rename a Durable Object, 0004 is safe only before any account was connected under an
  unscoped id; that prerequisite holds for the one deployment;
  `0005_item_text_provenance.sql` records whether stored item text is an excerpt and marks existing
  `reading:*` notification rows as excerpts.
- `0006_cli_sign_ins.sql` adds command-line sign-ins: `api_tokens` (one row per sign-in: id, user,
  approver, label, scopes, created, last used, when its refresh token expires unused, revoked),
  `api_token_hashes` (the hash of every access and refresh token, its kind and expiry, and for a
  refresh token when it was consumed and by which), `device_codes` (the device code's hash,
  the user code, label, address, status, approver and expiry; deleted when collected, when a
  denial or expiry is polled, or when a later sign-in start cleans expired rows) and `consumers`
  (each consumer's `acked_through` and last seen), plus a
  `ledger (user_id, id)` index for the stream. It also names the mute rule on the `received` line
  of each earlier arrival that rule skipped (the `skipped` line written right after it in the same
  transaction), so the stream leaves those arrivals out.
- `0007_item_text_purged_at.sql` adds `items.text_purged_at`, which the retention pass stamps.

The poller's Durable Object storage (one per sign-in, named by the user-scoped account id): the sealed
grant; for Basecamp, the seats (each Basecamp account with that user's person id there), the notification cursors
and thread cursors per seat, the round-robin seat resume point, and each project's registered
webhook id or polling-only classification; for GitHub, the login and user id recorded at sign-in,
the last `Last-Modified` and `ETag`, the newest activity timestamp read, the first-sync handoff
boundary, any unfinished paged catch-up boundary, and the earliest time the next read may call GitHub. One `AccountPoller` class serves every source: it picks the source's
driver (grant refresh, identity check, read, limits) from the account id. If the account's user row
is removed, the poller halts before refreshing or reading again.

## Hosting

One Worker at `onetray.app`: static assets for the screen; `/api/*` (the tray), `/oauth/*`
(sign-in), `/device` (approving a command-line sign-in), `/hooks/*` (wake-ups) and `/cli/*`
(command-line sign-ins and the stream) run the Worker first. D1 holds the rows; the `AccountPoller`
Durable Object (SQLite-backed) is each account's poller; a cron every 5 minutes re-arms lost
alarms and reopens deferred items whose date came. If a disconnect is interrupted after the poller
forgets its grant but before D1 records it, the Accounts page or next cron sweep settles the account
as disconnected.

Cloudflare Access protects the site; the Worker also verifies the Access JWT itself (RS256
against the team's keys, issuer, audience, expiry) and requires its email to belong to a row in
`users`; the owner's row is created from `OWNER_EMAIL` the first time it signs in, and no email is
ever rewritten. With `ACCESS_AUD` or `OWNER_EMAIL` unset, every signed-in path answers 403.
`/hooks/basecamp/*` must bypass Access (Basecamp cannot sign in) and is checked by its random path
segment; GitHub accounts have no hook secret or wake route. `/cli/*` must bypass Access too (an unattended terminal cannot complete an Access login)
and is checked by bearer token and rate limited per client address; `/device` stays behind
Access. Writes to `/api/*` must be JSON and same-origin.

Deployment and the owner's one-time steps: [deploy.md](deploy.md).
