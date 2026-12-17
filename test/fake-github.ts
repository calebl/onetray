/**
 * A fake GitHub (the OAuth token endpoint on github.com plus the REST API on api.github.com) answering fetch()
 * calls, shaped like GitHub's REST docs for notifications, users and emails: an unread-only, newest-first
 * notifications list with per_page/page paging and Link headers, Last-Modified and X-Poll-Interval on every
 * answer, and 304 to a matching If-Modified-Since. Nothing in the tests reaches the network.
 */
import type { GhEmail, GhThread, GhUser } from "../src/github/types";

export const GH_USER: GhUser = { id: 583231, login: "octo-owner", name: "Owner Person" };
export const REPO = "acme/widgets";
const API = "https://api.github.com";

/** One thread of GET /notifications. `number` names the issue or pull request; `type` defaults to PullRequest. */
export function thread(
  id: number | string,
  o: {
    reason?: string;
    at?: string;
    title?: string;
    type?: string;
    number?: number;
    repo?: string;
    unread?: boolean;
    subjectUrl?: string | null;
    latestCommentUrl?: string | null;
  } = {},
): GhThread {
  const repo = o.repo ?? REPO;
  const type = o.type ?? "PullRequest";
  const number = o.number ?? Number(id);
  const path = type === "Issue" ? "issues" : "pulls";
  const subjectUrl = o.subjectUrl !== undefined ? o.subjectUrl : `${API}/repos/${repo}/${path}/${number}`;
  return {
    id: String(id),
    unread: o.unread ?? true,
    reason: o.reason ?? "review_requested",
    updated_at: o.at ?? "2026-12-16T10:00:00Z",
    last_read_at: null,
    subject: { title: o.title ?? `Change ${id}`, type, url: subjectUrl, latest_comment_url: o.latestCommentUrl !== undefined ? o.latestCommentUrl : subjectUrl },
    repository: { full_name: repo, html_url: `https://github.com/${repo}` },
  };
}

/** `n` threads, newest first, one minute apart, ending at `newest`. */
export function threads(n: number, newest = "2026-12-16T12:00:00Z", firstId = 1): GhThread[] {
  return Array.from({ length: n }, (_, i) => thread(firstId + i, { at: new Date(Date.parse(newest) - i * 60_000).toISOString().replace(".000Z", "Z") }));
}

export class FakeGithub {
  user: GhUser = { ...GH_USER };
  emails: GhEmail[] = [
    { email: "owner@example.com", verified: true, primary: true },
    { email: "octo-owner@users.noreply.github.com", verified: true, primary: false },
  ];
  /** The scope the token endpoint reports as granted. */
  scope = "notifications,user:email";
  tokenError: string | null = null;
  pollInterval: number | null = 60;
  /** Path substrings whose calls answer `failStatus` (with `failHeaders`). */
  fail = new Set<string>();
  failStatus = 500;
  failHeaders: Record<string, string> = {};
  calls: string[] = [];
  /** The conditional validators each notifications call sent ("" when absent). */
  conditional: string[] = [];
  conditionalEtags: string[] = [];
  tokenCalls: URLSearchParams[] = [];
  private list: GhThread[] = [];
  private version = 0;
  lastModified = this.stamp();
  etag = this.tag();

  private stamp(): string {
    return new Date(Date.UTC(2026, 11, 16, 9, 0, this.version)).toUTCString();
  }

  private tag(): string {
    return `"notifications-${this.version}"`;
  }

  /** Replace the inbox; its validators move, as GitHub's do when anything changes. */
  set threads(list: GhThread[]) {
    this.list = list;
    this.version++;
    this.lastModified = this.stamp();
    this.etag = this.tag();
  }

  get threads(): GhThread[] {
    return this.list;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { ...(this.pollInterval !== null ? { "x-poll-interval": String(this.pollInterval) } : {}), ...extra };
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const path = url.pathname;
    this.calls.push(`${req.method} ${url.host}${path}${url.search}`);
    if (!req.headers.get("user-agent")) return new Response("User-Agent required", { status: 403 });
    if (url.host === "github.com" && path === "/login/oauth/access_token" && req.method === "POST") {
      const params = new URLSearchParams();
      for (const [k, v] of await req.formData()) params.set(k, String(v));
      this.tokenCalls.push(params);
      if (this.tokenError) return Response.json({ error: this.tokenError, error_description: "no" });
      return Response.json({ access_token: `gho_test-${this.tokenCalls.length}`, token_type: "bearer", scope: this.scope });
    }
    if (url.host !== "api.github.com") return new Response("not found", { status: 404 });
    if ([...this.fail].some((f) => path.includes(f))) return new Response("boom", { status: this.failStatus, headers: this.failHeaders });
    if (!req.headers.get("authorization")?.startsWith("Bearer gho_")) return new Response("unauthorized", { status: 401 });
    if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
    if (path === "/user") return Response.json(this.user, { headers: this.headers() });
    if (path === "/user/emails") return Response.json(this.emails, { headers: this.headers() });
    if (path === "/notifications") {
      const since = req.headers.get("if-modified-since") ?? "";
      const etag = req.headers.get("if-none-match") ?? "";
      this.conditional.push(since);
      this.conditionalEtags.push(etag);
      if ((since && since === this.lastModified) || (etag && etag === this.etag)) {
        return new Response(null, { status: 304, headers: this.headers({ "last-modified": this.lastModified, etag: this.etag }) });
      }
      const all = url.searchParams.get("all") === "true";
      const per = Math.min(Number(url.searchParams.get("per_page") ?? "50"), 50);
      const n = Number(url.searchParams.get("page") ?? "1");
      const list = this.list.filter((t) => all || t.unread !== false).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      const slice = list.slice((n - 1) * per, n * per);
      const headers = this.headers({ "last-modified": this.lastModified, etag: this.etag });
      if (n * per < list.length) {
        const next = new URL(url);
        next.searchParams.set("page", String(n + 1));
        headers.link = `<${next}>; rel="next"`;
      }
      return Response.json(slice, { headers });
    }
    return new Response("not found", { status: 404 });
  };
}
