/**
 * GitHub REST client, acting as the owner with their own OAuth App user token. It can only GET from
 * api.github.com: there is no way to write to GitHub through it. Every call either answers 2xx (or the 304 a
 * conditional notifications read asked for) or throws a GithubError naming the call and the status: no call
 * fails silently. Each instance counts its requests so a read stays inside its request budget.
 */
import { retryAfterSeconds, type Fetch } from "../basecamp/api";
import type { GhEmail, GhThread, GhUser } from "./types";

export const GITHUB_API = "https://api.github.com";
const API_VERSION = "2022-11-28";

export class GithubError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Seconds until GitHub accepts requests again, when it said (rate limits). */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
  }
}

export class GithubBudgetSpent extends Error {
  constructor() {
    super("request budget for this read is spent");
  }
}

export interface NotificationsPage {
  /** True when GitHub answered 304 to a conditional request: nothing changed, and it cost no rate limit. */
  notModified: boolean;
  threads: GhThread[];
  lastModified: string | null;
  etag: string | null;
  /** X-Poll-Interval: the fewest seconds GitHub asks between polls. */
  pollInterval: number | null;
  next: string | null;
}

function nextLink(link: string | null): string | null {
  if (!link) return null;
  const m = /<([^>]+)>;\s*rel="next"/.exec(link);
  return m ? m[1]! : null;
}

/** When a refused call may be retried: Retry-After, else the reset of a spent primary rate limit. */
function retryAfter(res: Response, now = Date.now()): number | null {
  const after = retryAfterSeconds(res.headers.get("retry-after"), now);
  if (after !== null) return after;
  if (res.headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    if (Number.isFinite(reset) && reset > 0) return Math.max(0, Math.ceil(reset - now / 1000));
  }
  return null;
}

export class GithubApi {
  used = 0;

  constructor(
    private token: string,
    private userAgent: string,
    private budget = 10,
    private fetcher: Fetch = (i, init) => fetch(i, init),
  ) {}

  remaining(): number {
    return this.budget - this.used;
  }

  /** One GET. Only api.github.com is ever called, and only with GET. */
  private async get(url: string, extra: Record<string, string> = {}): Promise<Response> {
    const target = new URL(url);
    if (target.origin !== GITHUB_API) throw new GithubError("GET refused outside api.github.com", 0);
    if (this.used >= this.budget) throw new GithubBudgetSpent();
    this.used++;
    const res = await this.fetcher(target.href, {
      method: "GET",
      headers: {
        authorization: `Bearer ${this.token}`,
        "user-agent": this.userAgent,
        accept: "application/vnd.github+json",
        "x-github-api-version": API_VERSION,
        ...extra,
      },
    });
    if (res.status === 304 && (extra["if-modified-since"] || extra["if-none-match"])) return res;
    if (!res.ok) {
      const after = retryAfter(res);
      const limited = res.status === 429 || (res.status === 403 && after !== null);
      throw new GithubError(`GET ${target.pathname}: HTTP ${res.status}${limited ? " (rate limited)" : ""}`, limited ? 429 : res.status, after);
    }
    return res;
  }

  private async json<T>(url: string): Promise<T> {
    const res = await this.get(url);
    try {
      return (await res.json()) as T;
    } catch {
      throw new GithubError(`GET ${new URL(url).pathname}: unreadable JSON`, res.status);
    }
  }

  user(): Promise<GhUser> {
    return this.json<GhUser>(`${GITHUB_API}/user`);
  }

  emails(): Promise<GhEmail[]> {
    return this.json<GhEmail[]>(`${GITHUB_API}/user/emails?per_page=100`);
  }

  /** One page of the unread notifications; validators make the first page conditional. */
  async notifications(url: string, validators?: { lastModified?: string; etag?: string }): Promise<NotificationsPage> {
    const res = await this.get(url, {
      ...(validators?.lastModified ? { "if-modified-since": validators.lastModified } : {}),
      ...(validators?.etag ? { "if-none-match": validators.etag } : {}),
    });
    const interval = Number(res.headers.get("x-poll-interval"));
    const pollInterval = Number.isFinite(interval) && interval > 0 ? interval : null;
    const lastModified = res.headers.get("last-modified") ?? validators?.lastModified ?? null;
    const etag = res.headers.get("etag") ?? validators?.etag ?? null;
    if (res.status === 304) return { notModified: true, threads: [], lastModified, etag, pollInterval, next: null };
    let threads: GhThread[];
    try {
      threads = (await res.json()) as GhThread[];
    } catch {
      throw new GithubError("GET /notifications: unreadable JSON", res.status);
    }
    if (!Array.isArray(threads)) throw new GithubError("GET /notifications: not a list", res.status);
    const linked = nextLink(res.headers.get("link"));
    const next = linked ? new URL(linked, url).href : null;
    if (next && new URL(next).origin !== GITHUB_API) throw new GithubError("GET /notifications: pagination left api.github.com", 0);
    return { notModified: false, threads, lastModified, etag, pollInterval, next };
  }
}
