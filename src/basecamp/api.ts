/**
 * Basecamp 5 REST client, acting as the owner with their own OAuth token.
 * Every call either answers 2xx with JSON or throws a BasecampError naming the call and the status:
 * no call fails silently. Each instance counts its requests so a poll stays inside the Worker's
 * per-invocation subrequest limit and Basecamp's "50 requests per 10 seconds" rate limit.
 */
import type { BcAuthorization, BcComment, BcLine, BcPerson, BcProject, BcReadings, BcWebhook } from "./types";

export const LAUNCHPAD = "https://launchpad.37signals.com";
const BASECAMP_API = "https://3.basecampapi.com";

export class BasecampError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter: number | null = null,
  ) {
    super(message);
  }
}

export class BudgetSpent extends Error {
  constructor() {
    super("request budget for this poll is spent");
  }
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export function retryAfterSeconds(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

export interface ThreadPage<T> {
  entries: T[];
  truncated: boolean;
}

function nextLink(link: string | null): string | null {
  if (!link) return null;
  const m = /<([^>]+)>;\s*rel="next"/.exec(link);
  return m ? m[1]! : null;
}

export class BasecampApi {
  used = 0;

  constructor(
    private token: string,
    private userAgent: string,
    private budget = 40,
    private fetcher: Fetch = (i, init) => fetch(i, init),
  ) {}

  remaining(): number {
    return this.budget - this.used;
  }

  private async call(method: string, url: string, body?: unknown): Promise<{ data: unknown; next: string | null }> {
    const target = new URL(url);
    const launchpadAuthorization = method === "GET" && body === undefined && target.origin === LAUNCHPAD && target.pathname === "/authorization.json";
    if (target.origin !== BASECAMP_API && !launchpadAuthorization) {
      throw new BasecampError(`${method} refused outside Basecamp`, 0);
    }
    if (this.used >= this.budget) throw new BudgetSpent();
    this.used++;
    const res = await this.fetcher(target.href, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        "user-agent": this.userAgent,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const where = `${method} ${target.pathname}`;
    if (!res.ok) {
      throw new BasecampError(`${where}: HTTP ${res.status}`, res.status, retryAfterSeconds(res.headers.get("retry-after")));
    }
    if (res.status === 204) return { data: null, next: null };
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        throw new BasecampError(`${where}: unreadable JSON`, res.status);
      }
    }
    const linked = nextLink(res.headers.get("link"));
    const next = linked ? new URL(linked, target).href : null;
    if (next && new URL(next).origin !== target.origin) throw new BasecampError(`${where}: pagination left Basecamp origin`, 0);
    return { data, next };
  }

  async get<T>(url: string): Promise<T> {
    return (await this.call("GET", url)).data as T;
  }

  /** Every page of a collection, following Link rel="next"; stops after `maxPages` with an error, never silently. */
  async all<T>(url: string, maxPages = 10): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = url;
    for (let page = 0; next; page++) {
      if (page >= maxPages) throw new BasecampError(`GET ${new URL(url).pathname}: more than ${maxPages} pages`, 0);
      const r: { data: unknown; next: string | null } = await this.call("GET", next);
      out.push(...((r.data as T[] | null) ?? []));
      next = r.next;
    }
    return out;
  }

  authorization(): Promise<BcAuthorization> {
    return this.get<BcAuthorization>(`${LAUNCHPAD}/authorization.json`);
  }

  profile(href: string): Promise<BcPerson> {
    return this.get<BcPerson>(`${href}/my/profile.json`);
  }

  readings(href: string): Promise<BcReadings> {
    return this.get<BcReadings>(`${href}/my/readings.json`);
  }

  /** Comments fetched from a recording, oldest first by id, with an explicit cap signal. */
  async comments(href: string, bucket: string, recording: number, maxPages = 20): Promise<ThreadPage<BcComment>> {
    const entries: BcComment[] = [];
    let next: string | null = `${href}/buckets/${bucket}/recordings/${recording}/comments.json`;
    for (let page = 0; next && page < maxPages; page++) {
      const r: { data: unknown; next: string | null } = await this.call("GET", next);
      entries.push(...((r.data as BcComment[] | null) ?? []));
      next = r.next;
    }
    return { entries: entries.sort((a, b) => a.id - b.id), truncated: next !== null };
  }

  /** Chat or Ping lines fetched newer than `after`, oldest first by id, with an explicit cap signal. */
  async lines(href: string, bucket: string, chat: number, after: number | null, maxPages = 4): Promise<ThreadPage<BcLine>> {
    const out = new Map<number, BcLine>();
    const url = `${href}/buckets/${bucket}/chats/${chat}/lines.json`;
    let next: string | null = url;
    let reached = false;
    for (let page = 0; next && page < maxPages; page++) {
      const r: { data: unknown; next: string | null } = await this.call("GET", next);
      const batch = (r.data as BcLine[] | null) ?? [];
      for (const l of batch) out.set(l.id, l);
      reached = batch.length === 0 || (after !== null && batch.some((l) => l.id <= after));
      next = reached ? null : r.next;
    }
    return { entries: [...out.values()].sort((a, b) => a.id - b.id), truncated: next !== null && !reached };
  }

  projects(href: string): Promise<BcProject[]> {
    return this.all<BcProject>(`${href}/projects.json`, 10);
  }

  webhooks(href: string, bucket: number): Promise<BcWebhook[]> {
    return this.all<BcWebhook>(`${href}/buckets/${bucket}/webhooks.json`, 3);
  }

  async createWebhook(href: string, bucket: number, payloadUrl: string): Promise<BcWebhook> {
    const r = await this.call("POST", `${href}/buckets/${bucket}/webhooks.json`, { payload_url: payloadUrl });
    return r.data as BcWebhook;
  }
}
