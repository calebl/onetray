/**
 * The Basecamp source: one read of the owner's /my/readings.json per seat (Basecamp account), and for each
 * unread notification whose cursor moved, one read of the thread it points at, turning it into items.
 * Read notifications are never listed.
 * The rules are basecamp-mate's (docs/notifications.md), translated to the REST API; docs/onetray.md
 * ("The Basecamp source") states them for onetray.
 *
 * This module is pure apart from the API calls it is given: it returns the items and the new cursors, and
 * the caller saves the items first and the cursors after (save, then advance).
 */
import type { AuthorRole, NewItem } from "../items";
import { history, htmlToText, oneLine } from "../util";
import { BudgetSpent, type BasecampApi, type ThreadPage } from "./api";
import type { BcComment, BcPerson, BcReading } from "./types";

/** One Basecamp account inside the owner's grant, with the owner's person there. */
export interface Seat {
  accountId: number;
  name: string;
  href: string;
  personId: number;
  personSgid?: string | null;
}

/** What the poller keeps per seat between reads. */
export interface SeatState {
  /** notification id -> its cursor (when it last became unread, else when it changed) */
  readings?: Record<string, string>;
  /** "<bucket>:<recording>" -> the newest comment or line id read there */
  threads?: Record<string, number>;
  pendingReadings?: string[];
  readAt?: string;
}

export interface UnreadBoundary {
  threadKey: string;
  readingKey: string;
  overflowKey: string | null;
  anchor: number | null;
  count: number;
  since: string | null;
}

export interface SeatRead {
  items: NewItem[];
  state: SeatState;
  notes: string[];
  /** notifications left for the next read (request budget spent or a thread read failed) */
  pending: number;
  failed: string[];
  unreadItemKeys: string[];
  unreadBoundaries: UnreadBoundary[];
}

/** Basecamp's own notifications, never the owner's input (basecamp-mate ignores them too). */
const QUIET = new Set(["BoostReport", "Bulletin", "Onboarding"]);

/** A notification's cursor: when it last became unread (new activity), else when it changed. */
export function stamp(r: BcReading): string {
  return r.unread_at || r.updated_at || r.created_at || "";
}

export interface Where {
  bucket: string | null;
  thread: number | null;
  anchor: number | null;
  path: string | null;
}

/** Where a notification points: the bucket and thread from subscription_url, the anchor from readable_identifier. */
export function parseReading(r: BcReading): Where {
  const m = /\/buckets\/(\d+)\/recordings\/(\d+)\//.exec(r.subscription_url ?? "");
  let anchor: number | null = null;
  const ident = r.readable_identifier ?? "";
  try {
    const gid = atob(ident + "=".repeat((4 - (ident.length % 4)) % 4));
    const a = /^gid:\/\/bc3\/Recording\/(\d+)$/.exec(gid);
    if (a) anchor = Number(a[1]);
  } catch {
    anchor = null;
  }
  if (anchor === null) {
    const f = /(?:#__recording_|@)(\d+)$/.exec(r.app_url ?? "");
    if (f) anchor = Number(f[1]);
  }
  const p = /basecamp(?:api)?\.com\/\d+\/(?:buckets\/\d+\/(?:card_tables\/)?)?([a-z_]+)/.exec(r.app_url ?? "");
  return { bucket: m ? m[1]! : null, thread: m ? Number(m[2]) : null, anchor, path: p ? p[1]! : null };
}

const READING_KINDS: Record<string, [string, string]> = {
  Assignment: ["assignment", "assigned you"],
  Completion: ["completion", "completed"],
  Reminder: ["checkin", "asked you (check-in)"],
  Mention: ["mention", "mentioned you"],
  Comment: ["comment", "commented"],
  Chat: ["chat", "wrote in chat"],
  Message: ["message", "posted a message"],
  Document: ["document", "posted a document"],
  Upload: ["upload", "uploaded a file"],
  Todo: ["todo", "added a to-do"],
  "Kanban::Card": ["card", "updated a card"],
  "Question::Answer": ["checkin-answer", "answered a check-in"],
  Event: ["event", "updated"],
};

export interface ReadOptions {
  agentEmails: string[];
  /** Thread reads stop when fewer requests than this remain; the rest wait for the next read. */
  reserve?: number;
}

function role(p: BcPerson | undefined, agents: string[]): AuthorRole {
  if (!p) return "unknown";
  if (p.email_address && agents.includes(p.email_address.toLowerCase())) return "agent";
  if (p.client) return "client";
  return "team";
}

export async function readSeat(api: BasecampApi, seat: Seat, state: SeatState, opts: ReadOptions): Promise<SeatRead> {
  const reserve = opts.reserve ?? 3;
  const readAt = new Date().toISOString();
  const data = await api.readings(seat.href); // a failed read throws: nothing moves, the next read retries
  // Only Basecamp's unread notifications (its Hey! menu's unread items) are read. Read notifications are never
  // listed: Basecamp keeps their `unread_at` after they are read, so that field cannot tell unread from read.
  const byId = new Map<number, BcReading>();
  for (const r of data.unreads ?? []) byId.set(r.id, r);
  const readings = [...byId.values()].sort((a, b) => stamp(a).localeCompare(stamp(b)) || a.id - b.id);

  const cursors = state.readings ?? {};
  const threads: Record<string, number> = { ...(state.threads ?? {}) };
  const next: Record<string, string> = {};
  const unreadIds = new Set(readings.map((r) => String(r.id)));
  // A notification left pending and read in Basecamp since is no longer unread: it is dropped, not retried.
  const pendingReadings = new Set((state.pendingReadings ?? []).filter((id) => unreadIds.has(id)));
  const items: NewItem[] = [];
  const notes: string[] = [];
  const failed: string[] = [];
  const unreadBoundaries: UnreadBoundary[] = [];
  const cache = new Map<string, ThreadPage<BcComment>>();
  let pending = 0;

  const person = (p: BcPerson | undefined) => ({
    authorId: p?.id != null ? String(p.id) : null,
    authorName: p?.name ?? null,
    authorEmail: p?.email_address ?? null,
    authorRole: role(p, opts.agentEmails),
  });
  const own = (p: BcPerson | undefined) => p?.id === seat.personId;
  const mentionsOwner = (html: string | undefined) =>
    !!seat.personSgid && !!html && html.includes(`sgid="${seat.personSgid}"`) && html.includes("vnd.basecamp.mention");
  const threadKey = (w: Where, r: BcReading) => `basecamp:${seat.accountId}:${w.bucket ?? "-"}:${w.thread ?? r.id}`;

  const readingItem = (r: BcReading, w: Where): NewItem => {
    const [kind, kindLabel] = READING_KINDS[r.type ?? ""] ?? ["notification", "notified you"];
    const text = htmlToText(r.content_excerpt ?? "");
    return {
      externalKey: `reading:${r.id}:${stamp(r)}`,
      kind,
      kindLabel,
      accountLabel: seat.name,
      ...person(r.creator),
      title: oneLine(r.title || text || "(untitled)"),
      text,
      textIsExcerpt: true,
      url: r.app_url ?? null,
      containerId: w.bucket,
      containerName: r.bucket_name ?? null,
      threadKey: threadKey(w, r),
      createdAt: stamp(r),
    };
  };

  const truncatedItem = (r: BcReading, w: Where): NewItem => ({
    externalKey: `thread-overflow:${w.bucket}:${w.thread}:${stamp(r)}`,
    kind: "thread-overflow",
    kindLabel: "has more activity",
    accountLabel: seat.name,
    authorId: null,
    authorName: "onetray",
    authorEmail: null,
    authorRole: "unknown",
    title: "More in this thread",
    text: "more in this thread than onetray read - open in Basecamp",
    textIsExcerpt: false,
    url: r.app_url ?? null,
    containerId: w.bucket,
    containerName: r.bucket_name ?? null,
    threadKey: threadKey(w, r),
    createdAt: stamp(r),
  });

  const entryItem = (
    r: BcReading,
    w: Where,
    c: BcComment,
    what: "comment" | "line",
    kind: string,
    kindLabel: string,
  ): NewItem => {
    const text = htmlToText(c.content ?? "");
    return {
      externalKey: `${what}:${c.id}`,
      kind,
      kindLabel,
      accountLabel: seat.name,
      ...person(c.creator),
      title: oneLine(what === "comment" ? c.parent?.title || r.title || text : r.title || text || "(chat)"),
      text,
      textIsExcerpt: false,
      url: c.app_url ?? r.app_url ?? null,
      containerId: w.bucket,
      containerName: c.bucket?.name ?? r.bucket_name ?? null,
      threadKey: threadKey(w, r),
      createdAt: c.created_at,
    };
  };

  /**
   * The thread's new comments (or a chat's new lines) since its cursor, one item each; the owner's own are
   * read past, never listed. On a first read, unread_count extends backward from the named readable; without
   * one, the read starts at its unread time or the previous read boundary. A notification that names an entry
   * the cursor already passed (a late @mention) lists that entry again: its key makes it the same item.
   */
  const readThread = async (r: BcReading, w: Where, chat: boolean): Promise<NewItem[]> => {
    const key = `${w.bucket}:${w.thread}`;
    const cursor = threads[key];
    const anchored = w.anchor !== null && w.anchor !== w.thread;
    const mentioned = new Set<number>();
    if (anchored && (r.type === "Mention" || r.section === "mentions")) mentioned.add(w.anchor!);
    let start = cursor ?? 0;
    let since: string | null = null;
    if (cursor === undefined) {
      if (anchored) start = w.anchor! - 1;
      else since = r.unread_at ?? state.readAt ?? null;
    }
    let page = cache.get(key);
    if (!page) {
      const after = cursor ?? (anchored && (r.unread_count ?? 1) === 1 ? w.anchor! - 1 : null);
      page = chat
        ? await api.lines(seat.href, w.bucket!, w.thread!, after)
        : await api.comments(seat.href, w.bucket!, w.thread!);
      cache.set(key, page);
    }
    const entries = page.entries;
    const newest = entries.reduce((m, c) => Math.max(m, c.id), 0);
    if (cursor === undefined && anchored && r.unread_count) {
      const unread = entries.filter((c) => c.id <= w.anchor! && !own(c.creator)).slice(-r.unread_count);
      if (unread.length) start = unread[0]!.id - 1;
    }
    const ping = r.section === "pings" || w.path === "circles";
    const out: NewItem[] = [];
    for (const c of entries) {
      const late = c.id <= start && mentioned.has(c.id);
      if (c.id <= start && !late) continue;
      if (!late && since && history(c.created_at, since)) continue; // there before the notification
      if (own(c.creator)) continue;
      const mention = mentioned.has(c.id) || mentionsOwner(c.content);
      const [kind, label] = mention
        ? ["mention", "mentioned you"]
        : chat
          ? ping
            ? ["ping", "wrote in a Ping"]
            : ["chat", "wrote in chat"]
          : ["comment", "commented"];
      out.push(entryItem(r, w, c, chat ? "line" : "comment", kind, label));
    }
    threads[key] = Math.max(cursor ?? 0, newest, start);
    if (page.truncated) out.push(truncatedItem(r, w));
    if (out.length === 0 && !(anchored && entries.some((c) => c.id === w.anchor))) out.push(readingItem(r, w));
    return out;
  };

  for (const r of readings) {
    const id = String(r.id);
    const s = stamp(r);
    const prev = cursors[id];
    if (r.section === "bubbles" || QUIET.has(r.type ?? "")) {
      next[id] = s;
      pendingReadings.delete(id);
      continue;
    }
    const w = parseReading(r);
    const anchored = w.anchor !== null && w.anchor !== w.thread;
    unreadBoundaries.push({
      threadKey: threadKey(w, r),
      readingKey: `reading:${r.id}:${s}`,
      overflowKey: w.bucket && w.thread !== null ? `thread-overflow:${w.bucket}:${w.thread}:${s}` : null,
      anchor: anchored ? w.anchor : null,
      count: Math.max(1, r.unread_count ?? 1),
      since: r.unread_at ?? null,
    });
    if (prev === s) {
      next[id] = s;
      pendingReadings.delete(id);
      continue;
    }
    const chat = r.section === "chats" || r.section === "pings" || w.path === "chats" || w.path === "circles";
    const thread = !!w.bucket && w.thread !== null && (chat || r.type === "Comment" || r.type === "Mention" ||
      (w.anchor !== null && w.anchor !== w.thread));
    if (!thread) {
      items.push(readingItem(r, w));
      next[id] = s;
      pendingReadings.delete(id);
      continue;
    }
    if (api.remaining() < reserve) {
      if (prev !== undefined) next[id] = prev;
      else pendingReadings.add(id);
      pending++;
      continue;
    }
    try {
      items.push(...(await readThread(r, w, chat)));
      next[id] = s;
      pendingReadings.delete(id);
    } catch (e) {
      if (prev !== undefined) next[id] = prev; // a failed read keeps the cursor: the next read retries
      else pendingReadings.add(id);
      pending++;
      if (!(e instanceof BudgetSpent)) failed.push(`${w.bucket}:${w.thread}: ${(e as Error).message}`);
    }
  }
  if (pending) notes.push(`${pending} notification(s) left for the next read`);
  return {
    items,
    state: {
      readings: next,
      threads,
      pendingReadings: pendingReadings.size ? [...pendingReadings] : undefined,
      readAt: pending ? (state.readAt ?? readAt) : readAt,
    },
    notes,
    pending,
    failed,
    unreadItemKeys: [...new Set(items.map((item) => item.externalKey))],
    unreadBoundaries,
  };
}
