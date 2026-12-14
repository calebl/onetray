/**
 * A fake Basecamp 5 (Launchpad plus one account's API) answering fetch() calls, shaped like the bc3-api docs
 * and basecamp-mate's test fixtures (tests/test_notifications.py note(), tests/test_sync.py line()).
 * Nothing in the tests reaches the network.
 */
import type { BcComment, BcPerson, BcReading } from "../src/basecamp/types";

export const ACCOUNT = 195539477;
export const HREF = `https://3.basecampapi.com/${ACCOUNT}`;
export const APP = `https://3.basecamp.com/${ACCOUNT}`;
export const OWNER: BcPerson = { id: 1001, name: "Owner Person", email_address: "owner@corp.example", attachable_sgid: "sgid-owner" };
export const JANE: BcPerson = { id: 2002, name: "Jane Doe", email_address: "jane@corp.example" };
export const CLIENT: BcPerson = { id: 3003, name: "Carl Client", email_address: "carl@client.example", client: true };
export const AGENT: BcPerson = { id: 4004, name: "firstmate", email_address: "agent@example.com" };
export const PROJECT = 2085958505;
export const IDENTITY = { id: 9999999, first_name: "Owner", last_name: "Person", email_address: "owner@example.com" };

export function gid(id: number): string {
  return btoa(`gid://bc3/Recording/${id}`).replace(/=+$/, "");
}

/** One item of /my/readings.json, as basecamp-mate's note() builds it. */
export function note(
  id: number,
  o: {
    type?: string;
    thread?: number;
    anchor?: number | null;
    path?: string;
    section?: string;
    bucket?: number;
    who?: BcPerson;
    at?: string;
    unread?: boolean;
    unreadCount?: number;
    title?: string;
    excerpt?: string;
  } = {},
): BcReading {
  const { type = "Comment", thread = 1, anchor = null, path = "todos", section = "inbox", bucket = PROJECT, who = JANE } = o;
  const at = o.at ?? "2026-12-10T10:00:01.000Z";
  const unread = o.unread ?? true;
  let app = path === "circles" ? `${APP}/circles/${bucket}` : `${APP}/buckets/${bucket}/${path === "cards" ? "card_tables/cards" : path}/${thread}`;
  if (anchor !== null && path === "chats") app += `@${anchor}`;
  else if (anchor !== null) app += `#__recording_${anchor}`;
  return {
    id,
    section,
    type,
    title: o.title ?? "Re: Launch plan",
    content_excerpt: o.excerpt ?? "hi",
    bucket_name: "The Leto Laptop",
    creator: who,
    created_at: at,
    // As Basecamp answers: a read notification keeps the `unread_at` of its last activity and gains a later
    // `read_at`, so only membership in `unreads` says it is unread.
    unread_at: at,
    updated_at: unread ? at : new Date(Date.parse(at) + 60_000).toISOString(),
    read_at: unread ? null : new Date(Date.parse(at) + 60_000).toISOString(),
    unread_count: unread ? (o.unreadCount ?? 1) : null,
    readable_identifier: gid(anchor ?? thread),
    app_url: app,
    subscription_url: `${HREF}/buckets/${bucket}/recordings/${thread}/subscription.json`,
  };
}

export function comment(id: number, o: { who?: BcPerson; content?: string; at?: string; parent?: number; title?: string } = {}): BcComment {
  const parent = o.parent ?? 1;
  return {
    id,
    created_at: o.at ?? "2026-12-10T10:00:00.000Z",
    content: o.content ?? "<div>Merge it</div>",
    creator: o.who ?? JANE,
    app_url: `${APP}/buckets/${PROJECT}/todos/${parent}#__recording_${id}`,
    parent: { id: parent, title: o.title ?? "Launch plan", type: "Todo" },
    bucket: { id: PROJECT, name: "The Leto Laptop" },
  };
}

export function line(id: number, o: { who?: BcPerson; content?: string; at?: string; chat?: number } = {}): BcComment {
  const chat = o.chat ?? 77;
  return {
    id,
    created_at: o.at ?? "2026-12-10T10:00:00.000Z",
    content: o.content ?? "where is it?",
    creator: o.who ?? JANE,
    app_url: `${APP}/buckets/${PROJECT}/chats/${chat}@${id}`,
    parent: { id: chat, title: "Campfire", type: "Chat::Transcript" },
    bucket: { id: PROJECT, name: "The Leto Laptop" },
  };
}

export const MENTION_OWNER = `<bc-attachment sgid="sgid-owner" content-type="application/vnd.basecamp.mention"><figure><figcaption>Owner</figcaption></figure></bc-attachment>`;

export class FakeBasecamp {
  identity = { ...IDENTITY };
  profile: BcPerson = { ...OWNER };
  unreads: BcReading[] = [];
  reads: BcReading[] = [];
  accounts = [{ product: "bc3", id: ACCOUNT, name: "Honcho Design", href: HREF, app_href: APP }];
  profiles = new Map<number, BcPerson>();
  seatReadings = new Map<number, { unreads: BcReading[]; reads: BcReading[] }>();
  comments = new Map<string, BcComment[]>(); // "<bucket>:<recording>"
  lines = new Map<string, BcComment[]>(); // "<bucket>:<chat>"
  projects = [{ id: PROJECT, name: "The Leto Laptop" }];
  hooks = new Map<string, { id: number; payload_url: string }[]>();
  /** Substrings of a path (or "token") whose calls answer `failStatus`. */
  fail = new Set<string>();
  failStatus = 500;
  pageSize = 0; // >0: collections are split into pages of this size with Link headers
  calls: string[] = [];
  tokenCalls: URLSearchParams[] = [];
  tokenError: { status: number; body: string; retryAfter?: string } | null = null;
  nextToken = 1;

  setComments(recording: number, list: BcComment[], bucket = PROJECT) {
    this.comments.set(`${bucket}:${recording}`, list);
  }

  setLines(chat: number, list: BcComment[], bucket = PROJECT) {
    this.lines.set(`${bucket}:${chat}`, list);
  }

  private page<T>(url: URL, list: T[]): Response {
    if (!this.pageSize) return Response.json(list);
    const n = Number(url.searchParams.get("page") ?? "1");
    const slice = list.slice((n - 1) * this.pageSize, n * this.pageSize);
    const headers: Record<string, string> = {};
    if (n * this.pageSize < list.length) {
      const next = new URL(url);
      next.searchParams.set("page", String(n + 1));
      headers.link = `<${next}>; rel="next"`;
    }
    return Response.json(slice, { headers });
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const path = url.pathname;
    this.calls.push(`${req.method} ${url.host}${path}${url.search}`);
    if (!req.headers.get("user-agent") && url.host !== "team.example.com") return new Response("User-Agent required", { status: 400 });
    if (url.host === "launchpad.37signals.com" && path === "/authorization/token") {
      const params = new URLSearchParams();
      for (const [k, v] of await req.formData()) params.set(k, String(v));
      this.tokenCalls.push(params);
      if (this.tokenError) {
        return new Response(this.tokenError.body, {
          status: this.tokenError.status,
          headers: this.tokenError.retryAfter ? { "retry-after": this.tokenError.retryAfter } : undefined,
        });
      }
      if (this.fail.has("token")) return new Response("no", { status: 401 });
      const n = this.nextToken++;
      return Response.json({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 1209600, token_type: "Bearer" });
    }
    if ([...this.fail].some((f) => f !== "token" && path.includes(f))) return new Response("boom", { status: this.failStatus });
    if (!req.headers.get("authorization")?.startsWith("Bearer ")) return new Response("unauthorized", { status: 401 });
    if (url.host === "launchpad.37signals.com" && path === "/authorization.json") {
      return Response.json({
        expires_at: "2026-12-24T00:00:00Z",
        identity: this.identity,
        accounts: this.accounts,
      });
    }
    const account = this.accounts.find((a) => url.origin === new URL(a.href).origin && path.startsWith(`/${a.id}/`));
    if (!account) return new Response("not found", { status: 404 });
    const local = path.replace(`/${account.id}`, "");
    if (local === "/my/profile.json") return Response.json(this.profiles.get(account.id) ?? this.profile);
    if (local === "/my/readings.json") {
      const readings = this.seatReadings.get(account.id);
      return Response.json({ unreads: readings?.unreads ?? this.unreads, reads: readings?.reads ?? this.reads, memories: [], bubble_ups: [] });
    }
    let m = /^\/buckets\/(\d+)\/recordings\/(\d+)\/comments\.json$/.exec(local);
    if (m) return this.page(url, [...(this.comments.get(`${m[1]}:${m[2]}`) ?? [])].sort((a, b) => a.id - b.id));
    m = /^\/buckets\/(\d+)\/chats\/(\d+)\/lines\.json$/.exec(local);
    if (m) return this.page(url, [...(this.lines.get(`${m[1]}:${m[2]}`) ?? [])].sort((a, b) => b.id - a.id)); // newest first
    if (local === "/projects.json") return this.page(url, this.projects);
    m = /^\/buckets\/(\d+)\/webhooks\.json$/.exec(local);
    if (m) {
      const bucket = Number(m[1]);
      const key = `${account.id}:${bucket}`;
      const list = this.hooks.get(key) ?? [];
      if (req.method === "POST") {
        const body = (await req.json()) as { payload_url: string };
        const hook = { id: 500 + list.length, payload_url: body.payload_url };
        this.hooks.set(key, [...list, hook]);
        return Response.json(hook, { status: 201 });
      }
      return this.page(url, list);
    }
    return new Response("not found", { status: 404 });
  };
}
