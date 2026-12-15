/**
 * The event stream a command-line sign-in reads: one user's ledger, in id order.
 *
 * An event is a ledger line that brings an item to the user's attention: `received` (it was stored),
 * `upgraded` (a later notification made it a mention), or `reopened` with `via: source` (a sync brought back
 * an item cleared as imported history). A line a mute rule covers names that rule and is never streamed;
 * neither are the user's own verbs. Which lines are events is fixed when each line is written, so reading the
 * same range again always gives the same events.
 *
 * The ledger id is the cursor. D1 commits one write at a time, so ids appear in order: a reader that sees
 * line N has seen every line before it. Each read stops at the user's newest line at that moment.
 */
import type { ItemRow } from "./db";
import { VerbError } from "./db";
import { nowIso } from "./util";

const STREAMED = "l.rule_id IS NULL AND (l.event IN ('received', 'upgraded') OR (l.event = 'reopened' AND l.via = 'source'))";

/**
 * The `settings` key holding the ledger id the stream is trimmed through. Nothing trims in this version, so it
 * is absent (0) and every cursor is served; a later purge raises it, and a cursor before it answers 410.
 */
export const TRIMMED_THROUGH_KEY = "stream.trimmed_through";

export const CONSUMER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The most consumers one user keeps; an acknowledgement under a new name past it is refused. */
export const MAX_CONSUMERS = 20;

const ITEM_COLUMNS = [
  "id", "source", "account_id", "account_label", "external_key", "kind", "kind_label", "author_id", "author_name", "author_email",
  "author_role", "title", "text", "text_is_excerpt", "url", "container_id", "container_name", "thread_key", "created_at", "received_at",
  "state", "outcome", "defer_until", "processed_at",
] as const;

export type StreamItem = Omit<Pick<ItemRow, (typeof ITEM_COLUMNS)[number]>, "text_is_excerpt"> & { text_is_excerpt: boolean };

export interface StreamEvent {
  /** The ledger id: pass the last one handled as `after`. */
  seq: number;
  event: "received" | "upgraded" | "reopened";
  via: string | null;
  at: string;
  /** The item as it is now. */
  item: StreamItem;
}

export type StreamPage =
  | { gone: false; events: StreamEvent[]; head: number; next: number; hasMore: boolean; keptAfter: number }
  | { gone: true; head: number; keptAfter: number };

/** Events after ledger id `after`, oldest first, at most `limit` of them. */
export async function readEvents(db: D1Database, userId: string, after: number, limit: number): Promise<StreamPage> {
  const head = "(SELECT COALESCE(MAX(id), 0) FROM ledger WHERE user_id = ?)";
  // One batch is one transaction: the head, the trim point and the page are read from the same state.
  const [headRes, keptRes, pageRes] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT ${head} AS head`).bind(userId),
    db.prepare("SELECT value FROM settings WHERE user_id = ? AND key = ?").bind(userId, TRIMMED_THROUGH_KEY),
    db
      .prepare(
        `SELECT l.id AS seq, l.event, l.via, l.at, ${ITEM_COLUMNS.map((c) => `i.${c}`).join(", ")}
         FROM ledger l JOIN items i ON i.id = l.item_id AND i.user_id = l.user_id
         WHERE l.user_id = ? AND l.id > ? AND l.id <= ${head} AND ${STREAMED}
         ORDER BY l.id LIMIT ?`,
      )
      .bind(userId, after, userId, limit + 1),
  ]);
  const headId = Number(headRes?.results[0]?.head ?? 0);
  const keptAfter = Number(keptRes?.results[0]?.value ?? 0) || 0;
  if (after < keptAfter) return { gone: true, head: headId, keptAfter };
  if (after > headId) throw new VerbError("after is beyond this stream's newest event; use a cursor this stream returned", 400);
  const rows = pageRes?.results ?? [];
  const hasMore = rows.length > limit;
  const events = rows.slice(0, limit).map((r): StreamEvent => {
    const item = Object.fromEntries(ITEM_COLUMNS.map((c) => [c, r[c]])) as unknown as StreamItem;
    item.text_is_excerpt = !!r.text_is_excerpt;
    return { seq: Number(r.seq), event: r.event as StreamEvent["event"], via: (r.via as string | null) ?? null, at: String(r.at), item };
  });
  // Every line up to the head was scanned unless the page filled, so the next read starts past the head.
  const next = hasMore ? events[events.length - 1]!.seq : headId;
  return { gone: false, events, head: headId, next, hasMore, keptAfter };
}

/** The user's newest ledger id: a cursor that starts the stream at "now", delivering no history. */
export async function streamHead(db: D1Database, userId: string): Promise<number> {
  const row = await db.prepare("SELECT COALESCE(MAX(id), 0) AS head FROM ledger WHERE user_id = ?").bind(userId).first<{ head: number }>();
  return Number(row?.head ?? 0);
}

export interface Consumer {
  name: string;
  acked_through: number;
  last_seen_at: string;
}

/**
 * Record that this consumer delivered everything through ledger id `through`. The cursor only moves forward:
 * acknowledging an older id (a replay) keeps the newer one.
 */
export async function ack(db: D1Database, userId: string, name: string, through: number, now = nowIso()): Promise<Consumer> {
  if (!CONSUMER_NAME.test(name)) throw new VerbError("consumer must be 1 to 64 letters, digits, dots, dashes or underscores");
  if (!Number.isSafeInteger(through) || through < 0) throw new VerbError("through must be a non-negative integer");
  if (through > (await streamHead(db, userId))) throw new VerbError("through is beyond this stream's newest event");
  const known = await db.prepare("SELECT 1 FROM consumers WHERE user_id = ? AND name = ?").bind(userId, name).first();
  if (!known) {
    const n = await db.prepare("SELECT COUNT(*) AS n FROM consumers WHERE user_id = ?").bind(userId).first<{ n: number }>();
    if ((n?.n ?? 0) >= MAX_CONSUMERS) throw new VerbError(`at most ${MAX_CONSUMERS} consumers per user`, 409);
  }
  const row = await db
    .prepare(
      `INSERT INTO consumers (user_id, name, acked_through, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, name) DO UPDATE SET acked_through = MAX(consumers.acked_through, excluded.acked_through), last_seen_at = excluded.last_seen_at
       RETURNING name, acked_through, last_seen_at`,
    )
    .bind(userId, name, through, now, now)
    .first<Consumer>();
  return row!;
}

export interface ConsumerStatus extends Consumer {
  /** Events after its acknowledged cursor. */
  waiting: number;
}

/** This user's consumers, most recently seen first, each with how many events wait past its cursor. */
export async function listConsumers(db: D1Database, userId: string): Promise<ConsumerStatus[]> {
  const r = await db
    .prepare(
      `SELECT c.name, c.acked_through, c.last_seen_at,
         (SELECT COUNT(*) FROM ledger l WHERE l.user_id = c.user_id AND l.id > c.acked_through AND ${STREAMED}) AS waiting
       FROM consumers c WHERE c.user_id = ? ORDER BY c.last_seen_at DESC, c.name`,
    )
    .bind(userId)
    .all<ConsumerStatus>();
  return r.results;
}
