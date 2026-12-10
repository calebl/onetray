/**
 * D1: accounts, items, the append-only ledger, mute rules, and the grouping inputs.
 * Every write that belongs together goes in one db.batch(), which D1 runs as one transaction.
 */
import { OWNER_ID } from "./env";
import { extractLinks, type NewItem } from "./items";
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

interface RuleRow {
  id: number;
  account_id: string;
  scope: MuteScope;
  value: string;
  label: string;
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
      .prepare("UPDATE accounts SET status = 'ok', status_detail = ?, last_ok_at = ? WHERE id = ? AND status <> 'disconnected'")
      .bind(detail, at, id)
      .run();
  } else {
    await db
      .prepare("UPDATE accounts SET status = ?, status_detail = ?, last_error_at = ? WHERE id = ? AND status <> 'disconnected'")
      .bind(status, detail, at, id)
      .run();
  }
}

export async function markDisconnected(db: D1Database, id: string): Promise<void> {
  await db
    .prepare("UPDATE accounts SET status = 'disconnected', status_detail = NULL, disconnected_at = ? WHERE id = ?")
    .bind(nowIso(), id)
    .run();
}

function ruleMatches(rule: RuleRow, accountId: string, it: { threadKey: string; authorId: string | null; containerId: string | null }): boolean {
  if (rule.account_id !== accountId) return false;
  if (rule.scope === "thread") return rule.value === it.threadKey;
  if (rule.scope === "sender") return it.authorId !== null && rule.value === it.authorId;
  return it.containerId !== null && rule.value === it.containerId;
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
  const rules = (
    await db.prepare("SELECT id, account_id, scope, value, label FROM rules WHERE user_id = ? AND account_id = ? AND active = 1").bind(OWNER_ID, accountId).all<RuleRow>()
  ).results;

  const stmts: D1PreparedStatement[] = [];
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
    const rule = rules.find((r) => ruleMatches(r, accountId, it));
    stmts.push(
      db
        .prepare(
          `INSERT INTO items (user_id, account_id, source, account_label, external_key, kind, kind_label, author_id, author_name,
             author_email, author_role, title, text, url, container_id, container_name, thread_key, created_at, received_at,
             state, outcome, processed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          OWNER_ID, accountId, source, it.accountLabel, it.externalKey, it.kind, it.kindLabel, it.authorId, it.authorName,
          it.authorEmail, it.authorRole, it.title, it.text, it.url, it.containerId, it.containerName, it.threadKey, it.createdAt, now,
          rule ? "processed" : "open", rule ? "skipped" : null, rule ? now : null,
        ),
      db.prepare(`INSERT INTO ledger (user_id, item_id, event, at) VALUES (?, ${idOf}, 'received', ?)`).bind(OWNER_ID, accountId, it.externalKey, now),
    );
    if (rule) {
      stmts.push(
        db
          .prepare(`INSERT INTO ledger (user_id, item_id, event, reason, rule_id, at) VALUES (?, ${idOf}, 'skipped', ?, ?, ?)`)
          .bind(OWNER_ID, accountId, it.externalKey, `muted ${rule.label}`, rule.id, now),
      );
      result.skipped++;
    } else {
      result.added++;
    }
    for (const l of extractLinks(it.text, it.url)) {
      stmts.push(
        db.prepare(`INSERT OR IGNORE INTO links (item_id, kind, value) VALUES (${idOf}, ?, ?)`).bind(accountId, it.externalKey, l.kind, l.value),
      );
    }
    if (it.authorId) {
      stmts.push(
        db
          .prepare(`INSERT OR IGNORE INTO people (item_id, role, source, person_id, name, email) VALUES (${idOf}, 'author', ?, ?, ?, ?)`)
          .bind(accountId, it.externalKey, source, it.authorId, it.authorName, it.authorEmail),
      );
    }
  }
  if (stmts.length) await db.batch(stmts);
  return result;
}

export interface ListQuery {
  view: View;
  source?: string | null;
  q?: string | null;
  limit?: number;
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
  if (query.q) {
    where.push("(i.title LIKE ? ESCAPE '\\' OR i.text LIKE ? ESCAPE '\\' OR i.author_name LIKE ? ESCAPE '\\' OR i.container_name LIKE ? ESCAPE '\\')");
    const like = `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    binds.push(like, like, like, like);
  }
  const order =
    query.view === "open" ? "i.created_at ASC, i.id ASC" : query.view === "deferred" ? "i.defer_until ASC, i.id ASC" : "i.processed_at DESC, i.id DESC";
  const limit = Math.min(Math.max(query.limit ?? 200, 1), 500);
  const r = await db
    .prepare(`SELECT i.* FROM items i WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ${limit}`)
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

/** Open and deferred items take a verb; a processed one needs Undo first. */
function processable(it: ItemRow): void {
  if (it.state === "processed") throw new VerbError(`item is already processed (${it.outcome})`, 409);
}

/** Done: the owner handled it where it lives (routed back), so `via: source`. */
export async function markDone(db: D1Database, id: number, now = nowIso()): Promise<void> {
  const it = await mustGet(db, id);
  processable(it);
  await db.batch([
    db.prepare("UPDATE items SET state = 'processed', outcome = 'done', defer_until = NULL, processed_at = ? WHERE id = ?").bind(now, id),
    db.prepare("INSERT INTO ledger (user_id, item_id, event, via, at) VALUES (?, ?, 'done', 'source', ?)").bind(OWNER_ID, id, now),
  ]);
}

export async function defer(db: D1Database, id: number, until: string, now = nowIso()): Promise<void> {
  const it = await mustGet(db, id);
  processable(it);
  const t = Date.parse(until);
  if (Number.isNaN(t)) throw new VerbError("until must be a date and time");
  if (t <= Date.parse(now)) throw new VerbError("until must be in the future");
  const iso = new Date(t).toISOString();
  await db.batch([
    db.prepare("UPDATE items SET state = 'deferred', outcome = NULL, defer_until = ?, processed_at = NULL WHERE id = ?").bind(iso, id),
    db.prepare("INSERT INTO ledger (user_id, item_id, event, until, at) VALUES (?, ?, 'deferred', ?, ?)").bind(OWNER_ID, id, iso, now),
  ]);
}

export async function drop(db: D1Database, id: number, reason: string | null, now = nowIso()): Promise<void> {
  const it = await mustGet(db, id);
  processable(it);
  await db.batch([
    db.prepare("UPDATE items SET state = 'processed', outcome = 'dismissed', defer_until = NULL, processed_at = ? WHERE id = ?").bind(now, id),
    db.prepare("INSERT INTO ledger (user_id, item_id, event, reason, at) VALUES (?, ?, 'dismissed', ?, ?)").bind(OWNER_ID, id, reason?.slice(0, 500) || null, now),
  ]);
}

const SCOPE_COLUMN: Record<MuteScope, "thread_key" | "author_id" | "container_id"> = {
  thread: "thread_key",
  sender: "author_id",
  container: "container_id",
};

/** Mute this thread, this sender, or this project: a rule, this item to Processed, and the open items it matches too. */
export async function mute(db: D1Database, id: number, scope: MuteScope, now = nowIso()): Promise<{ ruleId: number; label: string; also: number }> {
  const it = await mustGet(db, id);
  processable(it);
  const col = SCOPE_COLUMN[scope];
  if (!col) throw new VerbError("scope must be thread, sender or container");
  const value = it[col];
  if (!value) throw new VerbError(`this item has no ${scope} to mute`);
  const label =
    scope === "thread" ? `thread "${it.title.slice(0, 80)}"` : scope === "sender" ? it.author_name ?? `person ${value}` : `project ${it.container_name ?? value}`;
  const rule = await db
    .prepare("INSERT INTO rules (user_id, account_id, source, scope, value, label, item_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id")
    .bind(OWNER_ID, it.account_id, it.source, scope, value, label, id, now)
    .first<{ id: number }>();
  const ruleId = rule!.id;
  const others = `user_id = ? AND account_id = ? AND ${col} = ? AND state IN ('open', 'deferred') AND id <> ?`;
  const res = await db.batch([
    db.prepare("UPDATE items SET state = 'processed', outcome = 'muted', defer_until = NULL, processed_at = ? WHERE id = ?").bind(now, id),
    db.prepare("INSERT INTO ledger (user_id, item_id, event, rule_id, reason, at) VALUES (?, ?, 'muted', ?, ?, ?)").bind(OWNER_ID, id, ruleId, `muted ${label}`, now),
    db
      .prepare(`INSERT INTO ledger (user_id, item_id, event, rule_id, reason, at) SELECT user_id, id, 'skipped', ?, ?, ? FROM items WHERE ${others}`)
      .bind(ruleId, `muted ${label}`, now, OWNER_ID, it.account_id, value, id),
    db
      .prepare(`UPDATE items SET state = 'processed', outcome = 'skipped', defer_until = NULL, processed_at = ? WHERE ${others}`)
      .bind(now, OWNER_ID, it.account_id, value, id),
  ]);
  return { ruleId, label, also: res[3]?.meta.changes ?? 0 };
}

/**
 * Undo: back to Open, with a `reopened` line. Undoing a mute also ends its rule (`unmuted`) and reopens the
 * items that rule skipped whose last word is still that skip.
 */
export async function undo(db: D1Database, id: number, now = nowIso()): Promise<void> {
  const it = await mustGet(db, id);
  if (it.state === "open") throw new VerbError("item is already open", 409);
  const stmts: D1PreparedStatement[] = [
    db.prepare("UPDATE items SET state = 'open', outcome = NULL, defer_until = NULL, processed_at = NULL WHERE id = ?").bind(id),
    db.prepare("INSERT INTO ledger (user_id, item_id, event, via, at) VALUES (?, ?, 'reopened', 'undo', ?)").bind(OWNER_ID, id, now),
  ];
  if (it.outcome === "muted") {
    const rules = await db
      .prepare("SELECT id FROM rules WHERE user_id = ? AND item_id = ? AND active = 1")
      .bind(OWNER_ID, id)
      .all<{ id: number }>();
    for (const { id: ruleId } of rules.results) {
      const skippedLast = `id IN (SELECT l.item_id FROM ledger l WHERE l.rule_id = ? AND l.event = 'skipped'
        AND l.id = (SELECT MAX(m.id) FROM ledger m WHERE m.item_id = l.item_id))`;
      stmts.push(
        db.prepare("UPDATE rules SET active = 0, ended_at = ? WHERE id = ?").bind(now, ruleId),
        db.prepare("INSERT INTO ledger (user_id, item_id, event, rule_id, at) VALUES (?, ?, 'unmuted', ?, ?)").bind(OWNER_ID, id, ruleId, now),
        db
          .prepare(`UPDATE items SET state = 'open', outcome = NULL, processed_at = NULL WHERE state = 'processed' AND outcome = 'skipped' AND ${skippedLast}`)
          .bind(ruleId),
        db
          .prepare(
            `INSERT INTO ledger (user_id, item_id, event, via, rule_id, at)
             SELECT ?, l.item_id, 'reopened', 'unmute', ?, ? FROM ledger l WHERE l.rule_id = ? AND l.event = 'skipped'
               AND l.id = (SELECT MAX(m.id) FROM ledger m WHERE m.item_id = l.item_id)`,
          )
          .bind(OWNER_ID, ruleId, now, ruleId),
      );
    }
  }
  await db.batch(stmts);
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

export async function listRules(db: D1Database): Promise<Array<Record<string, unknown>>> {
  const r = await db
    .prepare("SELECT id, account_id, source, scope, value, label, item_id, created_at FROM rules WHERE user_id = ? AND active = 1 ORDER BY id DESC")
    .bind(OWNER_ID)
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
