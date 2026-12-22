/**
 * D1: accounts, items, the append-only ledger, mute rules, and the grouping inputs.
 * Every write that belongs together goes in one db.batch(), which D1 runs as one transaction.
 * Every function acts for one user, named by its required `userId`; the only exceptions say "AllUsers" or
 * "AnyUser" in their names and serve the callers that have no viewer (webhooks and the cron).
 */
import { sourceOfAccount } from "./driver";
import { extractLinks, type NewItem } from "./items";
import { isUserId, userOfAccount } from "./users";
import { nowIso } from "./util";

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
  text_purged_at: string | null;
}

export function accountId(userId: string, source: string, identityId: string): string {
  if (!isUserId(userId)) throw new Error("a user id must be set and must not contain '~'");
  return `${userId}~${source}-${identityId}`;
}

export async function upsertAccount(
  db: D1Database,
  userId: string,
  a: { id: string; source: string; identityId: string; identityName: string | null; identityEmail: string | null; label: string; hookPath: string | null },
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO accounts (id, user_id, source, identity_id, identity_name, identity_email, label, status, connected_at, hook_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?)
       ON CONFLICT(id) DO UPDATE SET identity_name = excluded.identity_name, identity_email = excluded.identity_email,
         label = excluded.label, status = 'ok', status_detail = NULL, connected_at = excluded.connected_at,
         disconnected_at = NULL, hook_path = CASE WHEN accounts.source = 'basecamp' THEN COALESCE(accounts.hook_path, excluded.hook_path) ELSE NULL END`,
    )
    .bind(a.id, userId, a.source, a.identityId, a.identityName, a.identityEmail, a.label, now, a.hookPath)
    .run();
}

export async function restoreAccount(db: D1Database, userId: string, account: AccountRow): Promise<void> {
  await db
    .prepare(
      `UPDATE accounts SET identity_name = ?, identity_email = ?, label = ?, status = ?, status_detail = ?, last_ok_at = ?,
         last_error_at = ?, connected_at = ?, disconnected_at = ?, hook_path = ? WHERE id = ? AND user_id = ?`,
    )
    .bind(
      account.identity_name, account.identity_email, account.label, account.status, account.status_detail, account.last_ok_at,
      account.last_error_at, account.connected_at, account.disconnected_at, account.hook_path, account.id, userId,
    )
    .run();
}

export async function deleteAccount(db: D1Database, userId: string, id: string): Promise<void> {
  await db.prepare("DELETE FROM accounts WHERE id = ? AND user_id = ?").bind(id, userId).run();
}

export async function getAccount(db: D1Database, userId: string, id: string): Promise<AccountRow | null> {
  return db.prepare("SELECT * FROM accounts WHERE id = ? AND user_id = ?").bind(id, userId).first<AccountRow>();
}

/** Unscoped, for a webhook (which has no viewer): the account with this id, whoever's it is. */
export async function getAccountAnyUser(db: D1Database, id: string): Promise<AccountRow | null> {
  return db.prepare("SELECT * FROM accounts WHERE id = ?").bind(id).first<AccountRow>();
}

export async function listAccounts(db: D1Database, userId: string): Promise<AccountRow[]> {
  const r = await db.prepare("SELECT * FROM accounts WHERE user_id = ? ORDER BY connected_at").bind(userId).all<AccountRow>();
  return r.results;
}

/** Unscoped, for the cron (which has no viewer): every user's accounts. */
export async function listAccountsAllUsers(db: D1Database): Promise<AccountRow[]> {
  const r = await db.prepare("SELECT * FROM accounts ORDER BY user_id, connected_at").all<AccountRow>();
  return r.results;
}

/** 'ok' records a good read; anything else records the cause in one line (never a token). */
export async function setAccountStatus(db: D1Database, userId: string, id: string, status: string, detail: string | null, at = nowIso()): Promise<void> {
  if (status === "ok") {
    await db
      .prepare("UPDATE accounts SET status = 'ok', status_detail = ?, last_ok_at = ? WHERE id = ? AND user_id = ? AND status <> 'disconnected'")
      .bind(detail, at, id, userId)
      .run();
  } else {
    await db
      .prepare("UPDATE accounts SET status = ?, status_detail = ?, last_error_at = ? WHERE id = ? AND user_id = ? AND status <> 'disconnected'")
      .bind(status, detail, at, id, userId)
      .run();
  }
}

export async function markDisconnected(db: D1Database, userId: string, id: string): Promise<void> {
  await db
    .prepare("UPDATE accounts SET status = 'disconnected', status_detail = NULL, disconnected_at = ? WHERE id = ? AND user_id = ?")
    .bind(nowIso(), id, userId)
    .run();
}

export interface InsertResult {
  added: number;
  skipped: number;
  upgraded: number;
  reopened: number;
}

const SOURCE_NAMES: Record<string, string> = { basecamp: "Basecamp", github: "GitHub" };

/** The ledger reason the imported-history action writes for an account of `source`. */
export function importedHistoryReason(source: string): string {
  return `cleared imported ${SOURCE_NAMES[source] ?? source} history`;
}

export const IMPORTED_HISTORY_REASON = importedHistoryReason("basecamp");
export const IMPORTED_HISTORY_VIA = "clear-history";

/**
 * A ledger line that records an outcome. An item's outcome is its last such line: an `upgraded` line only
 * records that a later notification made the item a mention, and never changes its state.
 */
const OUTCOME_LINE = "event <> 'upgraded'";

/**
 * Add a read's items in one transaction. An item already stored (same account and key) is not added again;
 * one cleared by the imported-history action is reconsidered against active mute rules, and one a later
 * notification calls a mention becomes a mention, with an `upgraded` ledger line. An item a mute rule
 * matches is stored straight into Processed with a `skipped` ledger line, and its `received` line (and any
 * `upgraded` line a matching rule covers) names that rule, so the event stream leaves it out.
 */
export async function insertItems(db: D1Database, userId: string, accountId: string, source: string, items: NewItem[], now = nowIso()): Promise<InsertResult> {
  const result: InsertResult = { added: 0, skipped: 0, upgraded: 0, reopened: 0 };
  if (userOfAccount(accountId) !== userId) throw new Error("the account belongs to another user");
  if (items.length === 0) return result;
  const unique = new Map<string, NewItem>();
  for (const it of items) {
    const had = unique.get(it.externalKey);
    if (!had || (it.kind === "mention" && had.kind !== "mention")) unique.set(it.externalKey, it);
  }
  const keys = [...unique.keys()];
  const existing = new Map<string, { kind: string; cleared: boolean }>();
  for (let i = 0; i < keys.length; i += 50) {
    const chunk = keys.slice(i, i + 50);
    const r = await db
      .prepare(
        `SELECT i.external_key, i.kind, EXISTS (
           SELECT 1 FROM ledger l WHERE l.item_id = i.id AND l.id = (SELECT MAX(last.id) FROM ledger last WHERE last.item_id = i.id AND last.${OUTCOME_LINE})
             AND l.event = 'dismissed' AND l.via = ?
         ) AS cleared
         FROM items i WHERE i.account_id = ? AND i.external_key IN (${chunk.map(() => "?").join(",")})`,
      )
      .bind(IMPORTED_HISTORY_VIA, accountId, ...chunk)
      .all<{ external_key: string; kind: string; cleared: number }>();
    for (const row of r.results) existing.set(row.external_key, { kind: row.kind, cleared: !!row.cleared });
  }
  const stmts: D1PreparedStatement[] = [];
  const insertedAt: number[] = [];
  const clearedAt: number[] = [];
  const idOf = "(SELECT id FROM items WHERE account_id = ? AND external_key = ?)";
  for (const it of unique.values()) {
    const ruleId = `(SELECT id FROM rules WHERE user_id = ? AND account_id = ? AND active = 1 AND (
      (scope = 'thread' AND value = ?) OR (scope = 'sender' AND value = ?) OR (scope = 'container' AND value = ?)
    ) ORDER BY id LIMIT 1)`;
    const ruleBinds = [userId, accountId, it.threadKey, it.authorId, it.containerId];
    const had = existing.get(it.externalKey);
    if (had !== undefined) {
      if (had.cleared) {
        clearedAt.push(stmts.length);
        stmts.push(
          db
            .prepare(
              `UPDATE items SET state = CASE WHEN ${ruleId} IS NULL THEN 'open' ELSE 'processed' END,
                 outcome = CASE WHEN ${ruleId} IS NULL THEN NULL ELSE 'skipped' END,
                 defer_until = NULL, processed_at = CASE WHEN ${ruleId} IS NULL THEN NULL ELSE ? END,
                 text = CASE WHEN ${ruleId} IS NULL AND text_purged_at IS NOT NULL THEN ? ELSE text END,
                 text_is_excerpt = CASE WHEN ${ruleId} IS NULL AND text_purged_at IS NOT NULL THEN ? ELSE text_is_excerpt END,
                 text_purged_at = CASE WHEN ${ruleId} IS NULL THEN NULL ELSE text_purged_at END
               WHERE account_id = ? AND external_key = ? RETURNING outcome`,
            )
            .bind(...ruleBinds, ...ruleBinds, ...ruleBinds, now, ...ruleBinds, it.text, ...ruleBinds, it.textIsExcerpt ? 1 : 0, ...ruleBinds, accountId, it.externalKey),
          db
            .prepare(`INSERT INTO ledger (user_id, item_id, event, via, at) SELECT ?, ${idOf}, 'reopened', 'source', ? WHERE ${ruleId} IS NULL`)
            .bind(userId, accountId, it.externalKey, now, ...ruleBinds),
          db
            .prepare(
              `INSERT INTO ledger (user_id, item_id, event, reason, rule_id, at)
               SELECT ?, ${idOf}, 'skipped', 'muted ' || label, id, ? FROM rules WHERE id = ${ruleId}`,
            )
            .bind(userId, accountId, it.externalKey, now, ...ruleBinds),
        );
        // The words come back with the reopen, so the links drawn from them do too; a no-op for an item that kept its words.
        for (const l of extractLinks(it.text, it.url)) {
          stmts.push(
            db
              .prepare(`INSERT OR IGNORE INTO links (item_id, kind, value, user_id) SELECT id, ?, ?, ? FROM items WHERE account_id = ? AND external_key = ? AND text_purged_at IS NULL`)
              .bind(l.kind, l.value, userId, accountId, it.externalKey),
          );
        }
      }
      if (it.kind === "mention" && had.kind !== "mention") {
        stmts.push(
          db.prepare("UPDATE items SET kind = 'mention', kind_label = ? WHERE account_id = ? AND external_key = ?").bind(it.kindLabel, accountId, it.externalKey),
          db
            .prepare(`INSERT INTO ledger (user_id, item_id, event, rule_id, at) VALUES (?, ${idOf}, 'upgraded', ${ruleId}, ?)`)
            .bind(userId, accountId, it.externalKey, ...ruleBinds, now),
        );
        result.upgraded++;
      }
      continue;
    }
    insertedAt.push(stmts.length);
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
          userId, accountId, source, it.accountLabel, it.externalKey, it.kind, it.kindLabel, it.authorId, it.authorName,
          it.authorEmail, it.authorRole, it.title, it.text, it.textIsExcerpt ? 1 : 0, it.url, it.containerId, it.containerName, it.threadKey, it.createdAt, now,
          ...ruleBinds, ...ruleBinds, ...ruleBinds, now,
        ),
      db
        .prepare(`INSERT INTO ledger (user_id, item_id, event, rule_id, at) VALUES (?, ${idOf}, 'received', ${ruleId}, ?)`)
        .bind(userId, accountId, it.externalKey, ...ruleBinds, now),
      db
        .prepare(
          `INSERT INTO ledger (user_id, item_id, event, reason, rule_id, at)
           SELECT ?, ${idOf}, 'skipped', 'muted ' || label, id, ? FROM rules
           WHERE id = ${ruleId}`,
        )
        .bind(userId, accountId, it.externalKey, now, ...ruleBinds),
    );
    for (const l of extractLinks(it.text, it.url)) {
      stmts.push(
        db.prepare(`INSERT OR IGNORE INTO links (item_id, kind, value, user_id) VALUES (${idOf}, ?, ?, ?)`).bind(accountId, it.externalKey, l.kind, l.value, userId),
      );
    }
    if (it.authorId) {
      stmts.push(
        db
          .prepare(`INSERT OR IGNORE INTO people (item_id, role, source, person_id, name, email, user_id) VALUES (${idOf}, 'author', ?, ?, ?, ?, ?)`)
          .bind(accountId, it.externalKey, source, it.authorId, it.authorName, it.authorEmail, userId),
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
    for (const index of clearedAt) {
      if (saved[index]?.results[0]?.outcome === "skipped") result.skipped++;
      else result.reopened++;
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

export async function listItems(db: D1Database, userId: string, query: ListQuery): Promise<ItemRow[]> {
  const now = query.now ?? nowIso();
  const where: string[] = ["i.user_id = ?"];
  const binds: unknown[] = [userId];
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

export async function counts(db: D1Database, userId: string, now = nowIso()): Promise<Record<View, number>> {
  const r = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN ${OPEN_WHERE} THEN 1 ELSE 0 END) AS open,
         SUM(CASE WHEN i.state = 'deferred' AND i.defer_until > ? THEN 1 ELSE 0 END) AS deferred,
         SUM(CASE WHEN i.state = 'processed' THEN 1 ELSE 0 END) AS processed
       FROM items i WHERE i.user_id = ?`,
    )
    .bind(now, now, userId)
    .first<Record<View, number | null>>();
  return { open: r?.open ?? 0, deferred: r?.deferred ?? 0, processed: r?.processed ?? 0 };
}

export async function getItem(db: D1Database, userId: string, id: number): Promise<ItemRow | null> {
  return db.prepare("SELECT * FROM items WHERE id = ? AND user_id = ?").bind(id, userId).first<ItemRow>();
}

export class VerbError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

async function mustGet(db: D1Database, userId: string, id: number): Promise<ItemRow> {
  const it = await getItem(db, userId, id);
  if (!it) throw new VerbError("no such item", 404);
  return it;
}

async function requireChanged(db: D1Database, userId: string, id: number, changes: number | undefined, message: string): Promise<void> {
  if (changes) return;
  await mustGet(db, userId, id);
  throw new VerbError(message, 409);
}

export async function markDone(db: D1Database, userId: string, id: number, via: "tray" | "source" = "tray", now = nowIso()): Promise<void> {
  const eligible = "id = ? AND user_id = ? AND state IN ('open', 'deferred')";
  const res = await db.batch([
    db.prepare(`INSERT INTO ledger (user_id, item_id, event, via, at) SELECT user_id, id, 'done', ?, ? FROM items WHERE ${eligible}`).bind(via, now, id, userId),
    db.prepare(`UPDATE items SET state = 'processed', outcome = 'done', defer_until = NULL, processed_at = ? WHERE ${eligible}`).bind(now, id, userId),
  ]);
  await requireChanged(db, userId, id, res[1]?.meta.changes, "item is already processed");
}

export async function defer(db: D1Database, userId: string, id: number, until: string, now = nowIso()): Promise<void> {
  const t = Date.parse(until);
  if (Number.isNaN(t)) throw new VerbError("until must be a date and time");
  if (t <= Date.parse(now)) throw new VerbError("until must be in the future");
  const iso = new Date(t).toISOString();
  const eligible = "id = ? AND user_id = ? AND state IN ('open', 'deferred')";
  const res = await db.batch([
    db.prepare(`INSERT INTO ledger (user_id, item_id, event, until, at) SELECT user_id, id, 'deferred', ?, ? FROM items WHERE ${eligible}`).bind(iso, now, id, userId),
    db.prepare(`UPDATE items SET state = 'deferred', outcome = NULL, defer_until = ?, processed_at = NULL WHERE ${eligible}`).bind(iso, id, userId),
  ]);
  await requireChanged(db, userId, id, res[1]?.meta.changes, "item is already processed");
}

export async function drop(db: D1Database, userId: string, id: number, reason: string | null, now = nowIso()): Promise<void> {
  const eligible = "id = ? AND user_id = ? AND state IN ('open', 'deferred')";
  const res = await db.batch([
    db.prepare(`INSERT INTO ledger (user_id, item_id, event, reason, at) SELECT user_id, id, 'dismissed', ?, ? FROM items WHERE ${eligible}`).bind(reason?.slice(0, 500) || null, now, id, userId),
    db.prepare(`UPDATE items SET state = 'processed', outcome = 'dismissed', defer_until = NULL, processed_at = ? WHERE ${eligible}`).bind(now, id, userId),
  ]);
  await requireChanged(db, userId, id, res[1]?.meta.changes, "item is already processed");
}

/** Every Open item of one sign-in to Processed (`dismissed`, `via: clear-history`); the source is the account id's. */
export async function clearImportedHistoryItems(db: D1Database, userId: string, accountId: string, now = nowIso()): Promise<number> {
  const source = sourceOfAccount(accountId);
  const eligible = "user_id = ? AND account_id = ? AND source = ? AND state = 'open'";
  const res = await db.batch([
    db
      .prepare(`INSERT INTO ledger (user_id, item_id, event, via, reason, at) SELECT user_id, id, 'dismissed', ?, ?, ? FROM items WHERE ${eligible}`)
      .bind(IMPORTED_HISTORY_VIA, importedHistoryReason(source), now, userId, accountId, source),
    db
      .prepare(`UPDATE items SET state = 'processed', outcome = 'dismissed', defer_until = NULL, processed_at = ? WHERE ${eligible}`)
      .bind(now, userId, accountId, source),
  ]);
  return res[1]?.meta.changes ?? 0;
}

const SCOPE_COLUMN: Record<MuteScope, "thread_key" | "author_id" | "container_id"> = {
  thread: "thread_key",
  sender: "author_id",
  container: "container_id",
};

/** Mute this thread, this sender, or this project: a rule, this item to Processed, and the open items it matches too. */
export async function mute(db: D1Database, userId: string, id: number, scope: MuteScope, now = nowIso()): Promise<{ ruleId: number; label: string; also: number }> {
  const it = await mustGet(db, userId, id);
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
      .bind(scope, value, label, now, id, userId),
    db
      .prepare(`INSERT INTO ledger (user_id, item_id, event, rule_id, reason, at) SELECT user_id, id, 'muted', ${ruleId}, ?, ? FROM items WHERE ${eligible}`)
      .bind(userId, id, `muted ${label}`, now, id, userId),
    db
      .prepare(`INSERT INTO ledger (user_id, item_id, event, rule_id, reason, at) SELECT user_id, id, 'skipped', ${ruleId}, ?, ? FROM items WHERE ${others} AND ${activeRule}`)
      .bind(userId, id, `muted ${label}`, now, userId, it.account_id, value, id, userId, id),
    db
      .prepare(`UPDATE items SET state = 'processed', outcome = 'skipped', defer_until = NULL, processed_at = ? WHERE ${others} AND ${activeRule}`)
      .bind(now, userId, it.account_id, value, id, userId, id),
    db
      .prepare(`UPDATE items SET state = 'processed', outcome = 'muted', defer_until = NULL, processed_at = ? WHERE ${eligible}`)
      .bind(now, id, userId),
  ]);
  await requireChanged(db, userId, id, res[4]?.meta.changes, "item is already processed");
  const rule = await db.prepare("SELECT id FROM rules WHERE user_id = ? AND item_id = ? AND active = 1").bind(userId, id).first<{ id: number }>();
  return { ruleId: rule!.id, label, also: res[3]?.meta.changes ?? 0 };
}

/**
 * Undo: back to Open, with a `reopened` line. Undoing a mute also ends its rule (`unmuted`) and reopens the
 * items that rule skipped whose last word is still that skip.
 */
export async function undo(db: D1Database, userId: string, id: number, now = nowIso()): Promise<void> {
  const eligible = "id = ? AND user_id = ? AND state <> 'open'";
  const activeRules = "SELECT id FROM rules WHERE user_id = ? AND item_id = ? AND active = 1";
  const skippedLast = `id IN (SELECT l.item_id FROM ledger l WHERE l.rule_id IN (${activeRules}) AND l.event = 'skipped'
    AND l.id = (SELECT MAX(m.id) FROM ledger m WHERE m.item_id = l.item_id AND m.${OUTCOME_LINE}))`;
  const res = await db.batch([
    db
      .prepare(`INSERT INTO ledger (user_id, item_id, event, rule_id, at) SELECT ?, ?, 'unmuted', id, ? FROM rules WHERE id IN (${activeRules})`)
      .bind(userId, id, now, userId, id),
    db.prepare(`INSERT INTO ledger (user_id, item_id, event, via, at) SELECT user_id, id, 'reopened', 'undo', ? FROM items WHERE ${eligible}`).bind(now, id, userId),
    db
      .prepare(`UPDATE items SET state = 'open', outcome = NULL, defer_until = NULL, processed_at = NULL WHERE user_id = ? AND state = 'processed' AND outcome = 'skipped' AND ${skippedLast}`)
      .bind(userId, userId, id),
    db
      .prepare(
        `INSERT INTO ledger (user_id, item_id, event, via, rule_id, at)
         SELECT ?, l.item_id, 'reopened', 'unmute', l.rule_id, ? FROM ledger l
         WHERE l.rule_id IN (${activeRules}) AND l.event = 'skipped'
           AND l.id = (SELECT MAX(m.id) FROM ledger m WHERE m.item_id = l.item_id AND m.${OUTCOME_LINE})`,
      )
      .bind(userId, now, userId, id),
    db.prepare(`UPDATE rules SET active = 0, ended_at = ? WHERE id IN (${activeRules})`).bind(now, userId, id),
    db.prepare(`UPDATE items SET state = 'open', outcome = NULL, defer_until = NULL, processed_at = NULL WHERE ${eligible}`).bind(id, userId),
  ]);
  await requireChanged(db, userId, id, res[5]?.meta.changes, "item is already open");
}

/**
 * The cron's half of Defer, for every user at once: items whose date came are reopened with a `reopened`
 * (`via: defer`) line, each line carrying its own item's user.
 */
export async function reopenDueAllUsers(db: D1Database, now = nowIso()): Promise<number> {
  const due = "state = 'deferred' AND defer_until <= ?";
  const res = await db.batch([
    db.prepare(`INSERT INTO ledger (user_id, item_id, event, via, at) SELECT user_id, id, 'reopened', 'defer', ? FROM items WHERE ${due}`).bind(now, now),
    db.prepare(`UPDATE items SET state = 'open', defer_until = NULL WHERE ${due}`).bind(now),
  ]);
  return res[1]?.meta.changes ?? 0;
}

export async function itemLedger(db: D1Database, userId: string, id: number): Promise<Array<Record<string, unknown>>> {
  const r = await db
    .prepare("SELECT event, via, until, reason, rule_id, at FROM ledger WHERE item_id = ? AND user_id = ? ORDER BY id")
    .bind(id, userId)
    .all();
  return r.results;
}

/** A sign-in state for this user; only the same user can complete it. */
export async function newOAuthState(db: D1Database, userId: string, source: string, state: string): Promise<void> {
  const now = nowIso();
  await db.batch([
    db.prepare("DELETE FROM oauth_states WHERE created_at < ?").bind(new Date(Date.now() - 15 * 60 * 1000).toISOString()),
    db.prepare("INSERT INTO oauth_states (state, user_id, source, created_at) VALUES (?, ?, ?, ?)").bind(state, userId, source, now),
  ]);
}

/** True once for this user's state started within 10 minutes; it is consumed either way. Another user's state is left alone. */
export async function takeOAuthState(db: D1Database, userId: string, source: string, state: string): Promise<boolean> {
  const row = await db
    .prepare("DELETE FROM oauth_states WHERE state = ? AND source = ? AND user_id = ? RETURNING created_at")
    .bind(state, source, userId)
    .first<{ created_at: string }>();
  return !!row && Date.now() - Date.parse(row.created_at) < 10 * 60 * 1000;
}

/** How long a processed item keeps its message words before the cron blanks them. */
export const TEXT_RETENTION_DAYS = 14;
const TEXT_RETENTION_MS = TEXT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const PURGE_CHUNK = 25;
/** Each chunk costs two D1 queries and a Worker invocation on the free plan gets 50, so a run leaves the rest for the next one. */
const PURGE_MAX_CHUNKS = 10;

/**
 * The cron's retention pass, for every user at once: an item processed more than TEXT_RETENTION_DAYS ago
 * has its words set to '' and `text_purged_at` stamped, and the links drawn from those words are deleted
 * (the item's own link stays, with the references it yields). Titles, authors, containers, the ledger and mute
 * rules are left alone. Each chunk is one transaction; a call blanks at most PURGE_MAX_CHUNKS chunks, so a large
 * backlog (the first run, or a big Clear imported history coming due together) clears over successive cron runs.
 * The deletes are guarded by this call's stamp, so an item Undone between the read and the write keeps its words and links. Returns how many items were blanked.
 */
export async function purgeExpiredTextAllUsers(db: D1Database, now = nowIso()): Promise<number> {
  const cutoff = new Date(Date.parse(now) - TEXT_RETENTION_MS).toISOString();
  let total = 0;
  for (let chunk = 0; chunk < PURGE_MAX_CHUNKS; chunk++) {
    const due = await db
      .prepare("SELECT id, url FROM items WHERE state = 'processed' AND processed_at < ? AND text_purged_at IS NULL ORDER BY id LIMIT ?")
      .bind(cutoff, PURGE_CHUNK)
      .all<{ id: number; url: string | null }>();
    if (due.results.length === 0) return total;
    const stmts: D1PreparedStatement[] = [];
    for (const row of due.results) {
      const own = extractLinks("", row.url);
      stmts.push(
        db
          .prepare("UPDATE items SET text = '', text_purged_at = ? WHERE id = ? AND state = 'processed' AND processed_at < ? AND text_purged_at IS NULL")
          .bind(now, row.id, cutoff),
        db
          .prepare(
            `DELETE FROM links WHERE item_id = ? AND EXISTS (SELECT 1 FROM items WHERE id = ? AND text_purged_at = ?)
             ${own.length ? `AND (kind, value) NOT IN (VALUES ${own.map(() => "(?, ?)").join(", ")})` : ""}`,
          )
          .bind(row.id, row.id, now, ...own.flatMap((l) => [l.kind, l.value])),
      );
    }
    const res = await db.batch(stmts);
    let changed = 0;
    for (let i = 0; i < res.length; i += 2) changed += res[i]?.meta.changes ?? 0;
    total += changed;
    // A chunk that blanked nothing would be read again forever.
    if (changed === 0) return total;
  }
  return total;
}
