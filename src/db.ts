/**
 * D1: accounts, items, the append-only ledger, mute rules, and the grouping inputs.
 * Every write that belongs together goes in one db.batch(), which D1 runs as one transaction.
 */
import { OWNER_ID } from "./env";
import { extractLinks, type NewItem } from "./items";
import { history, nowIso } from "./util";

export type View = "open" | "deferred" | "processed";
export type MuteScope = "thread" | "sender" | "container";

export interface AccountRow {
  id: string;
  user_id: string;
  source: string;
  identity_id: string;
  identity_name: string | null;
  identity_email: string | null;
  label: string;
  status: string;
  status_detail: string | null;
  last_ok_at: string | null;
  last_error_at: string | null;
  connected_at: string;
  disconnected_at: string | null;
  hook_path: string | null;
}

export interface ItemRow {
  id: number;
  account_id: string;
  source: string;
  account_label: string;
  external_key: string;
  kind: string;
  kind_label: string;
  author_id: string | null;
  author_name: string | null;
  author_email: string | null;
  author_role: string | null;
  title: string;
  text: string;
  text_is_excerpt: number;
  url: string | null;
  container_id: string | null;
  container_name: string | null;
  thread_key: string;
  created_at: string;
  received_at: string;
  state: string;
  outcome: string | null;
  defer_until: string | null;
  processed_at: string | null;
}

export function accountId(source: string, identityId: string, userId = OWNER_ID): string {
  return `${userId}~${source}-${identityId}`;
}

export async function ensureOwner(db: D1Database, email: string): Promise<void> {
  await db
    .prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET email = excluded.email")
    .bind(OWNER_ID, email.toLowerCase(), nowIso())
    .run();
}

export async function upsertAccount(
  db: D1Database,
  a: { id: string; source: string; identityId: string; identityName: string | null; identityEmail: string | null; label: string; hookPath: string },
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO accounts (id, user_id, source, identity_id, identity_name, identity_email, label, status, connected_at, hook_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?)
       ON CONFLICT(id) DO UPDATE SET identity_name = excluded.identity_name, identity_email = excluded.identity_email,
         label = excluded.label, status = 'ok', status_detail = NULL, connected_at = excluded.connected_at,
         disconnected_at = NULL, hook_path = COALESCE(accounts.hook_path, excluded.hook_path)`,
    )
    .bind(a.id, OWNER_ID, a.source, a.identityId, a.identityName, a.identityEmail, a.label, now, a.hookPath)
    .run();
}

export async function restoreAccount(db: D1Database, account: AccountRow): Promise<void> {
  await db
    .prepare(
      `UPDATE accounts SET identity_name = ?, identity_email = ?, label = ?, status = ?, status_detail = ?, last_ok_at = ?,
         last_error_at = ?, connected_at = ?, disconnected_at = ?, hook_path = ? WHERE id = ? AND user_id = ?`,
    )
    .bind(
      account.identity_name, account.identity_email, account.label, account.status, account.status_detail, account.last_ok_at,
      account.last_error_at, account.connected_at, account.disconnected_at, account.hook_path, account.id, account.user_id,
    )
    .run();
}

export async function deleteAccount(db: D1Database, id: string): Promise<void> {
  await db.prepare("DELETE FROM accounts WHERE id = ? AND user_id = ?").bind(id, OWNER_ID).run();
}

export async function getAccount(db: D1Database, id: string): Promise<AccountRow | null> {
  return db.prepare("SELECT * FROM accounts WHERE id = ? AND user_id = ?").bind(id, OWNER_ID).first<AccountRow>();
}

export async function listAccounts(db: D1Database): Promise<AccountRow[]> {
  const r = await db.prepare("SELECT * FROM accounts WHERE user_id = ? ORDER BY connected_at").bind(OWNER_ID).all<AccountRow>();
  return r.results;
}

/** 'ok' records a good read; anything else records the cause in one line (never a token). */
export async function setAccountStatus(db: D1Database, id: string, status: string, detail: string | null, at = nowIso()): Promise<void> {
  if (status === "ok") {
    await db
      .prepare("UPDATE accounts SET status = 'ok', status_detail = ?, last_ok_at = ? WHERE id = ? AND user_id = ? AND status <> 'disconnected'")
      .bind(detail, at, id, OWNER_ID)
      .run();
  } else {
    await db
      .prepare("UPDATE accounts SET status = ?, status_detail = ?, last_error_at = ? WHERE id = ? AND user_id = ? AND status <> 'disconnected'")
      .bind(status, detail, at, id, OWNER_ID)
      .run();
  }
}

export async function markDisconnected(db: D1Database, id: string): Promise<void> {
  await db
    .prepare("UPDATE accounts SET status = 'disconnected', status_detail = NULL, disconnected_at = ? WHERE id = ? AND user_id = ?")
    .bind(nowIso(), id, OWNER_ID)
    .run();
}

export interface InsertResult {
  added: number;
  skipped: number;
  upgraded: number;
}

/**
 * Add a read's items in one transaction. An item already stored (same account and key) is not added again;
 * one stored as a comment that a later notification calls a mention becomes a mention. An item a mute rule
 * matches is stored straight into Processed with a `skipped` ledger line.
 */
export async function insertItems(db: D1Database, accountId: string, source: string, items: NewItem[], now = nowIso()): Promise<InsertResult> {
  const result: InsertResult = { added: 0, skipped: 0, upgraded: 0 };
  if (items.length === 0) return result;
  const unique = new Map<string, NewItem>();
  for (const it of items) {
    const had = unique.get(it.externalKey);
    if (!had || (it.kind === "mention" && had.kind !== "mention")) unique.set(it.externalKey, it);
  }
  const keys = [...unique.keys()];
  const existing = new Map<string, string>();
  for (let i = 0; i < keys.length; i += 50) {
    const chunk = keys.slice(i, i + 50);
    const r = await db
      .prepare(`SELECT external_key, kind FROM items WHERE account_id = ? AND external_key IN (${chunk.map(() => "?").join(",")})`)
      .bind(accountId, ...chunk)
      .all<{ external_key: string; kind: string }>();
    for (const row of r.results) existing.set(row.external_key, row.kind);
  }
  const stmts: D1PreparedStatement[] = [];
  const insertedAt: number[] = [];
  const idOf = "(SELECT id FROM items WHERE account_id = ? AND external_key = ?)";
  for (const it of unique.values()) {
    const had = existing.get(it.externalKey);
    if (had !== undefined) {
      if (it.kind === "mention" && had !== "mention") {
        stmts.push(
          db.prepare("UPDATE items SET kind = 'mention', kind_label = ? WHERE account_id = ? AND external_key = ?").bind(it.kindLabel, accountId, it.externalKey),
        );
        result.upgraded++;
      }
      continue;
    }
    insertedAt.push(stmts.length);
    const ruleId = `(SELECT id FROM rules WHERE user_id = ? AND account_id = ? AND active = 1 AND (
      (scope = 'thread' AND value = ?) OR (scope = 'sender' AND value = ?) OR (scope = 'container' AND value = ?)
    ) ORDER BY id LIMIT 1)`;
    const ruleBinds = [OWNER_ID, accountId, it.threadKey, it.authorId, it.containerId];
    stmts.push(
      db
        .prepare(
          `INSERT INTO items (user_id, account_id, source, account_label, external_key, kind, kind_label, author_id, author_name,
             author_email, author_role, title, text, text_is_excerpt, url, container_id, container_name, thread_key, created_at, received_at,
             state, outcome, processed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
             CASE WHEN ${ruleId} IS NULL THEN 'open' ELSE 'processed' END,
             CASE WHEN ${ruleId} IS NULL THEN NULL ELSE 'skipped' END,
             CASE WHEN ${ruleId} IS NULL THEN NULL ELSE ? END)
           RETURNING outcome`,
        )
        .bind(
          OWNER_ID, accountId, source, it.accountLabel, it.externalKey, it.kind, it.kindLabel, it.authorId, it.authorName,
          it.authorEmail, it.authorRole, it.title, it.text, it.textIsExcerpt ? 1 : 0, it.url, it.containerId, it.containerName, it.threadKey, it.createdAt, now,
          ...ruleBinds, ...ruleBinds, ...ruleBinds, now,
        ),
      db.prepare(`INSERT INTO ledger (user_id, item_id, event, at) VALUES (?, ${idOf}, 'received', ?)`).bind(OWNER_ID, accountId, it.externalKey, now),
      db
        .prepare(
          `INSERT INTO ledger (user_id, item_id, event, reason, rule_id, at)
           SELECT ?, ${idOf}, 'skipped', 'muted ' || label, id, ? FROM rules
           WHERE id = ${ruleId}`,
        )
        .bind(OWNER_ID, accountId, it.externalKey, now, ...ruleBinds),
    );
    for (const l of extractLinks(it.text, it.url)) {
      stmts.push(
        db.prepare(`INSERT OR IGNORE INTO links (item_id, kind, value, user_id) VALUES (${idOf}, ?, ?, ?)`).bind(accountId, it.externalKey, l.kind, l.value, OWNER_ID),
      );
    }
    if (it.authorId) {
      stmts.push(
        db
          .prepare(`INSERT OR IGNORE INTO people (item_id, role, source, person_id, name, email, user_id) VALUES (${idOf}, 'author', ?, ?, ?, ?, ?)`)
          .bind(accountId, it.externalKey, source, it.authorId, it.authorName, it.authorEmail, OWNER_ID),
      );
    }
  }
  if (stmts.length) {
    const saved = await db.batch<{ outcome: string | null }>(stmts);
    result.added = 0;
    for (const index of insertedAt) {
      if (saved[index]?.results[0]?.outcome === "skipped") result.skipped++;
      else result.added++;
    }
  }
  return result;
}

export interface ListQuery {
  view: View;
  source?: string | null;
  limit?: number;
  offset?: number;
  now?: string;
}

const OPEN_WHERE = "(i.state = 'open' OR (i.state = 'deferred' AND i.defer_until <= ?))";

export async function listItems(db: D1Database, query: ListQuery): Promise<ItemRow[]> {
  const now = query.now ?? nowIso();
  const where: string[] = ["i.user_id = ?"];
  const binds: unknown[] = [OWNER_ID];
  if (query.view === "open") {
    where.push(OPEN_WHERE);
    binds.push(now);
  } else if (query.view === "deferred") {
    where.push("i.state = 'deferred' AND i.defer_until > ?");
    binds.push(now);
  } else {
    where.push("i.state = 'processed'");
  }
  if (query.source) {
    where.push("i.source = ?");
    binds.push(query.source);
  }
  const order =
    query.view === "open" ? "i.created_at ASC, i.id ASC" : query.view === "deferred" ? "i.defer_until ASC, i.id ASC" : "i.processed_at DESC, i.id DESC";
  const limit = typeof query.limit === "number" && Number.isFinite(query.limit) ? Math.min(Math.max(Math.trunc(query.limit), 1), 500) : 200;
  const offset = typeof query.offset === "number" && Number.isFinite(query.offset) ? Math.max(Math.trunc(query.offset), 0) : 0;
  binds.push(limit, offset);
  const r = await db
    .prepare(`SELECT i.* FROM items i WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .bind(...binds)
    .all<ItemRow>();
  return r.results;
}

export async function counts(db: D1Database, now = nowIso()): Promise<Record<View, number>> {
  const r = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN ${OPEN_WHERE} THEN 1 ELSE 0 END) AS open,
         SUM(CASE WHEN i.state = 'deferred' AND i.defer_until > ? THEN 1 ELSE 0 END) AS deferred,
         SUM(CASE WHEN i.state = 'processed' THEN 1 ELSE 0 END) AS processed
       FROM items i WHERE i.user_id = ?`,
    )
    .bind(now, now, OWNER_ID)
    .first<Record<View, number | null>>();
  return { open: r?.open ?? 0, deferred: r?.deferred ?? 0, processed: r?.processed ?? 0 };
}

export async function getItem(db: D1Database, id: number): Promise<ItemRow | null> {
  return db.prepare("SELECT * FROM items WHERE id = ? AND user_id = ?").bind(id, OWNER_ID).first<ItemRow>();
}

export class VerbError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

async function mustGet(db: D1Database, id: number): Promise<ItemRow> {
  const it = await getItem(db, id);
  if (!it) throw new VerbError("no such item", 404);
  return it;
}

async function requireChanged(db: D1Database, id: number, changes: number | undefined, message: string): Promise<void> {
  if (changes) return;
  await mustGet(db, id);
  throw new VerbError(message, 409);
}

export async function markDone(db: D1Database, id: number, via: "tray" | "source" = "tray", now = nowIso()): Promise<void> {
  const eligible = "id = ? AND user_id = ? AND state IN ('open', 'deferred')";
  const res = await db.batch([
    db.prepare(`INSERT INTO ledger (user_id, item_id, event, via, at) SELECT user_id, id, 'done', ?, ? FROM items WHERE ${eligible}`).bind(via, now, id, OWNER_ID),
    db.prepare(`UPDATE items SET state = 'processed', outcome = 'done', defer_until = NULL, processed_at = ? WHERE ${eligible}`).bind(now, id, OWNER_ID),
  ]);
  await requireChanged(db, id, res[1]?.meta.changes, "item is already processed");
}

export async function defer(db: D1Database, id: number, until: string, now = nowIso()): Promise<void> {
  const t = Date.parse(until);
  if (Number.isNaN(t)) throw new VerbError("until must be a date and time");
  if (t <= Date.parse(now)) throw new VerbError("until must be in the future");
  const iso = new Date(t).toISOString();
  const eligible = "id = ? AND user_id = ? AND state IN ('open', 'deferred')";
  const res = await db.batch([
    db.prepare(`INSERT INTO ledger (user_id, item_id, event, until, at) SELECT user_id, id, 'deferred', ?, ? FROM items WHERE ${eligible}`).bind(iso, now, id, OWNER_ID),
    db.prepare(`UPDATE items SET state = 'deferred', outcome = NULL, defer_until = ?, processed_at = NULL WHERE ${eligible}`).bind(iso, id, OWNER_ID),
  ]);
  await requireChanged(db, id, res[1]?.meta.changes, "item is already processed");
}

export async function drop(db: D1Database, id: number, reason: string | null, now = nowIso()): Promise<void> {
  const eligible = "id = ? AND user_id = ? AND state IN ('open', 'deferred')";
  const res = await db.batch([
    db.prepare(`INSERT INTO ledger (user_id, item_id, event, reason, at) SELECT user_id, id, 'dismissed', ?, ? FROM items WHERE ${eligible}`).bind(reason?.slice(0, 500) || null, now, id, OWNER_ID),
    db.prepare(`UPDATE items SET state = 'processed', outcome = 'dismissed', defer_until = NULL, processed_at = ? WHERE ${eligible}`).bind(now, id, OWNER_ID),
  ]);
  await requireChanged(db, id, res[1]?.meta.changes, "item is already processed");
}

/** The ledger reason on items the one-time clean-up of the earlier history import dropped. */
export const NOT_UNREAD_REASON = "not unread in Basecamp: cleared from the first import";

/**
 * One-time clean-up of the history an earlier version imported: drop each open item of one Basecamp seat that
 * is not represented by a currently unread item. Ledger lines are appended (`dismissed`), never edited, so
 * Undo brings any of them back. Deferred and processed items are left as the owner set them.
 */
export async function dropNotUnread(
  db: D1Database,
  accountId: string,
  threadPrefix: string,
  unreadItemKeys: string[],
  unreadBoundaries: Array<{ threadKey: string; readingKey: string; overflowKey: string | null; anchor: number | null; count: number; since: string | null }>,
  now = nowIso(),
): Promise<number> {
  const rows = await db
    .prepare("SELECT id, external_key, thread_key, created_at FROM items WHERE user_id = ? AND account_id = ? AND state = 'open' AND substr(thread_key, 1, ?) = ?")
    .bind(OWNER_ID, accountId, threadPrefix.length, threadPrefix)
    .all<{ id: number; external_key: string; thread_key: string; created_at: string }>();
  const keep = new Set(unreadItemKeys);
  for (const boundary of unreadBoundaries) {
    keep.add(boundary.readingKey);
    if (boundary.overflowKey) keep.add(boundary.overflowKey);
    const entries = rows.results
      .map((row) => ({ row, id: /^(?:comment|line):(\d+)$/.exec(row.external_key)?.[1] }))
      .filter((entry) => entry.row.thread_key === boundary.threadKey && entry.id !== undefined);
    for (const entry of entries) {
      if (!history(entry.row.created_at, boundary.since)) keep.add(entry.row.external_key);
    }
    if (boundary.anchor === null) continue;
    const anchored = entries.filter((entry) => Number(entry.id) <= boundary.anchor!).sort((a, b) => Number(b.id) - Number(a.id));
    for (const entry of anchored.slice(0, boundary.count)) keep.add(entry.row.external_key);
  }
  const dropIds = rows.results.filter((row) => !keep.has(row.external_key)).map((row) => row.id);
  if (dropIds.length === 0) return 0;
  const eligible = "user_id = ? AND id IN (SELECT value FROM json_each(?))";
  const ids = JSON.stringify(dropIds);
  const res = await db.batch([
    db
      .prepare(`INSERT INTO ledger (user_id, item_id, event, reason, at) SELECT user_id, id, 'dismissed', ?, ? FROM items WHERE ${eligible}`)
      .bind(NOT_UNREAD_REASON, now, OWNER_ID, ids),
    db.prepare(`UPDATE items SET state = 'processed', outcome = 'dismissed', defer_until = NULL, processed_at = ? WHERE ${eligible}`).bind(now, OWNER_ID, ids),
  ]);
  return res[1]?.meta.changes ?? 0;
}

const SCOPE_COLUMN: Record<MuteScope, "thread_key" | "author_id" | "container_id"> = {
  thread: "thread_key",
  sender: "author_id",
  container: "container_id",
};

/** Mute this thread, this sender, or this project: a rule, this item to Processed, and the open items it matches too. */
export async function mute(db: D1Database, id: number, scope: MuteScope, now = nowIso()): Promise<{ ruleId: number; label: string; also: number }> {
  const it = await mustGet(db, id);
  const col = SCOPE_COLUMN[scope];
  if (!col) throw new VerbError("scope must be thread, sender or container");
  const value = it[col];
  if (!value) throw new VerbError(`this item has no ${scope} to mute`);
  const label =
    scope === "thread" ? `thread "${it.title.slice(0, 80)}"` : scope === "sender" ? it.author_name ?? `person ${value}` : `project ${it.container_name ?? value}`;
  const eligible = "id = ? AND user_id = ? AND state IN ('open', 'deferred')";
  const ruleId = "(SELECT id FROM rules WHERE user_id = ? AND item_id = ? AND active = 1)";
  const activeRule = "EXISTS (SELECT 1 FROM rules WHERE user_id = ? AND item_id = ? AND active = 1)";
  const others = `user_id = ? AND account_id = ? AND ${col} = ? AND state IN ('open', 'deferred') AND id <> ?`;
  const res = await db.batch([
    db
      .prepare(
        `INSERT INTO rules (user_id, account_id, source, scope, value, label, item_id, created_at)
         SELECT user_id, account_id, source, ?, ?, ?, id, ? FROM items WHERE ${eligible}`,
      )
      .bind(scope, value, label, now, id, OWNER_ID),
    db
      .prepare(`INSERT INTO ledger (user_id, item_id, event, rule_id, reason, at) SELECT user_id, id, 'muted', ${ruleId}, ?, ? FROM items WHERE ${eligible}`)
      .bind(OWNER_ID, id, `muted ${label}`, now, id, OWNER_ID),
    db
      .prepare(`INSERT INTO ledger (user_id, item_id, event, rule_id, reason, at) SELECT user_id, id, 'skipped', ${ruleId}, ?, ? FROM items WHERE ${others} AND ${activeRule}`)
      .bind(OWNER_ID, id, `muted ${label}`, now, OWNER_ID, it.account_id, value, id, OWNER_ID, id),
    db
      .prepare(`UPDATE items SET state = 'processed', outcome = 'skipped', defer_until = NULL, processed_at = ? WHERE ${others} AND ${activeRule}`)
      .bind(now, OWNER_ID, it.account_id, value, id, OWNER_ID, id),
    db
      .prepare(`UPDATE items SET state = 'processed', outcome = 'muted', defer_until = NULL, processed_at = ? WHERE ${eligible}`)
      .bind(now, id, OWNER_ID),
  ]);
  await requireChanged(db, id, res[4]?.meta.changes, "item is already processed");
  const rule = await db.prepare("SELECT id FROM rules WHERE user_id = ? AND item_id = ? AND active = 1").bind(OWNER_ID, id).first<{ id: number }>();
  return { ruleId: rule!.id, label, also: res[3]?.meta.changes ?? 0 };
}

/**
 * Undo: back to Open, with a `reopened` line. Undoing a mute also ends its rule (`unmuted`) and reopens the
 * items that rule skipped whose last word is still that skip.
 */
export async function undo(db: D1Database, id: number, now = nowIso()): Promise<void> {
  const eligible = "id = ? AND user_id = ? AND state <> 'open'";
  const activeRules = "SELECT id FROM rules WHERE user_id = ? AND item_id = ? AND active = 1";
  const skippedLast = `id IN (SELECT l.item_id FROM ledger l WHERE l.rule_id IN (${activeRules}) AND l.event = 'skipped'
    AND l.id = (SELECT MAX(m.id) FROM ledger m WHERE m.item_id = l.item_id))`;
  const res = await db.batch([
    db
      .prepare(`INSERT INTO ledger (user_id, item_id, event, rule_id, at) SELECT ?, ?, 'unmuted', id, ? FROM rules WHERE id IN (${activeRules})`)
      .bind(OWNER_ID, id, now, OWNER_ID, id),
    db.prepare(`INSERT INTO ledger (user_id, item_id, event, via, at) SELECT user_id, id, 'reopened', 'undo', ? FROM items WHERE ${eligible}`).bind(now, id, OWNER_ID),
    db
      .prepare(`UPDATE items SET state = 'open', outcome = NULL, defer_until = NULL, processed_at = NULL WHERE user_id = ? AND state = 'processed' AND outcome = 'skipped' AND ${skippedLast}`)
      .bind(OWNER_ID, OWNER_ID, id),
    db
      .prepare(
        `INSERT INTO ledger (user_id, item_id, event, via, rule_id, at)
         SELECT ?, l.item_id, 'reopened', 'unmute', l.rule_id, ? FROM ledger l
         WHERE l.rule_id IN (${activeRules}) AND l.event = 'skipped'
           AND l.id = (SELECT MAX(m.id) FROM ledger m WHERE m.item_id = l.item_id)`,
      )
      .bind(OWNER_ID, now, OWNER_ID, id),
    db.prepare(`UPDATE rules SET active = 0, ended_at = ? WHERE id IN (${activeRules})`).bind(now, OWNER_ID, id),
    db.prepare(`UPDATE items SET state = 'open', outcome = NULL, defer_until = NULL, processed_at = NULL WHERE ${eligible}`).bind(id, OWNER_ID),
  ]);
  await requireChanged(db, id, res[5]?.meta.changes, "item is already open");
}

/** The cron's half of Defer: items whose date came are reopened with a `reopened` (`via: defer`) line. */
export async function reopenDue(db: D1Database, now = nowIso()): Promise<number> {
  const due = "user_id = ? AND state = 'deferred' AND defer_until <= ?";
  const res = await db.batch([
    db.prepare(`INSERT INTO ledger (user_id, item_id, event, via, at) SELECT user_id, id, 'reopened', 'defer', ? FROM items WHERE ${due}`).bind(now, OWNER_ID, now),
    db.prepare(`UPDATE items SET state = 'open', defer_until = NULL WHERE ${due}`).bind(OWNER_ID, now),
  ]);
  return res[1]?.meta.changes ?? 0;
}

export async function itemLedger(db: D1Database, id: number): Promise<Array<Record<string, unknown>>> {
  const r = await db
    .prepare("SELECT event, via, until, reason, rule_id, at FROM ledger WHERE item_id = ? AND user_id = ? ORDER BY id")
    .bind(id, OWNER_ID)
    .all();
  return r.results;
}

export async function newOAuthState(db: D1Database, source: string, state: string): Promise<void> {
  const now = nowIso();
  await db.batch([
    db.prepare("DELETE FROM oauth_states WHERE created_at < ?").bind(new Date(Date.now() - 15 * 60 * 1000).toISOString()),
    db.prepare("INSERT INTO oauth_states (state, user_id, source, created_at) VALUES (?, ?, ?, ?)").bind(state, OWNER_ID, source, now),
  ]);
}

/** True once for a state started within 10 minutes; it is consumed either way. */
export async function takeOAuthState(db: D1Database, source: string, state: string): Promise<boolean> {
  const row = await db
    .prepare("DELETE FROM oauth_states WHERE state = ? AND source = ? AND user_id = ? RETURNING created_at")
    .bind(state, source, OWNER_ID)
    .first<{ created_at: string }>();
  return !!row && Date.now() - Date.parse(row.created_at) < 10 * 60 * 1000;
}
