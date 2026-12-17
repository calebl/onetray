/**
 * The GitHub source: the owner's unread notifications (GET /notifications, all=false), as GitHub's own inbox
 * lists them. Each unread thread activity is one item, keyed by the thread and its `updated_at`, so a thread
 * that gets new activity (including one the owner read on GitHub, which turns unread again) is a new item.
 * Read notifications are never listed, and nothing is ever written to GitHub. docs/onetray.md ("The GitHub
 * source") states the rules.
 *
 * This module is pure apart from the API calls it is given: it returns the items and the new cursor, and the
 * caller saves the items first and the cursor after (save, then advance).
 */
import type { NewItem } from "../items";
import { oneLine } from "../util";
import { GITHUB_API, type GithubApi } from "./api";
import type { GhThread } from "./types";

/** At most this many threads are listed by the first read; the rest are handed off to GitHub. */
export const READ_CAP = 100;
const PER_PAGE = 50;
export const NOTIFICATIONS_URL = `${GITHUB_API}/notifications?all=false&per_page=${PER_PAGE}`;
const INBOX_URL = "https://github.com/notifications";

export interface GithubCursorPoint {
  updatedAt: string;
  id: string;
}

interface GithubCatchup {
  /** The completed cursor this catch-up must reach. */
  stop: GithubCursorPoint;
  /** The newest and oldest activities already returned from this catch-up. */
  newest: GithubCursorPoint;
  through: GithubCursorPoint;
  /** The next page in the same GitHub snapshot. */
  next: string;
  lastModified: string | null;
}

/** What the poller keeps between reads. */
export interface GithubCursor {
  /** Distinguishes an empty completed first sync from a first sync not yet attempted. */
  initialized?: boolean;
  /** The Last-Modified of the last completed list read, sent back as If-Modified-Since. */
  lastModified?: string;
  /** The newest activity read so far. */
  newest?: GithubCursorPoint;
  /** On the first read, the oldest listed activity; older threads were handed off to GitHub. */
  floor?: GithubCursorPoint;
  /** An unfinished later read, resumed on the next poll without losing its original boundary. */
  catchup?: GithubCatchup;
}

export interface GithubRead {
  items: NewItem[];
  cursor: GithubCursor;
  /** X-Poll-Interval from GitHub, in seconds, when it sent one. */
  pollInterval: number | null;
  notModified: boolean;
}

export interface Reader {
  login: string;
}

const REASONS: Record<string, [string, string]> = {
  mention: ["mention", "mentioned you"],
  team_mention: ["team-mention", "mentioned your team"],
  review_requested: ["review", "requested your review"],
  assign: ["assignment", "assigned you"],
  author: ["author", "updated a thread you opened"],
  comment: ["comment", "updated a thread you commented on"],
  state_change: ["state-change", "updated a thread whose state you changed"],
  manual: ["subscribed", "updated a thread you subscribed to"],
  subscribed: ["subscribed", "updated a repository you watch"],
  ci_activity: ["ci", "finished a workflow run you triggered"],
  invitation: ["invitation", "invited you to a repository"],
  security_alert: ["security", "raised a security alert"],
  security_advisory_credit: ["security", "credited you on a security advisory"],
  approval_requested: ["approval", "requested your deployment approval"],
  member_feature_requested: ["feature-request", "requested a feature for your organization"],
  agent_session_finished: ["agent", "finished an agent session"],
};

const TYPES: Record<string, string> = {
  PullRequest: "pull request",
  Issue: "issue",
  Commit: "commit",
  Release: "release",
  Discussion: "discussion",
  CheckSuite: "workflow run",
  RepositoryVulnerabilityAlert: "security alert",
  RepositoryInvitation: "invitation",
};

/** The kind and its words for a notification's `reason`. */
export function kindOf(reason: string): [string, string] {
  return REASONS[reason] ?? ["notification", "notified you"];
}

const SEGMENT = "[A-Za-z0-9_.-]+";
const REPO_PATH = new RegExp(`^/repos/(${SEGMENT})/(${SEGMENT})/`);

/**
 * The page on github.com a thread opens, built from its API `subject.url` (GitHub gives no web URL):
 * `/repos/o/r/pulls/12` is `github.com/o/r/pull/12`, `issues/12` stays `issues/12`, `commits/<sha>` is
 * `commit/<sha>`. When `latest_comment_url` names a comment on that issue or pull request, the link jumps to it.
 * Anything else opens the repository's matching page, and with no repository GitHub's notifications inbox.
 */
export function webUrl(t: GhThread): string {
  const repo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(t.repository?.full_name ?? "") ? t.repository.full_name : null;
  const base = repo ? `https://github.com/${repo}` : null;
  const api = (u: string | null | undefined): URL | null => {
    try {
      const parsed = u ? new URL(u) : null;
      return parsed && parsed.origin === GITHUB_API ? parsed : null;
    } catch {
      return null;
    }
  };
  const subject = api(t.subject?.url);
  const m = subject ? REPO_PATH.exec(subject.pathname) : null;
  if (subject && m) {
    const at = `https://github.com/${m[1]}/${m[2]}`;
    const rest = subject.pathname.slice(m[0].length);
    let page: string | null = null;
    let n: RegExpExecArray | null;
    if ((n = /^pulls\/(\d+)$/.exec(rest))) page = `${at}/pull/${n[1]}`;
    else if ((n = /^issues\/(\d+)$/.exec(rest))) page = `${at}/issues/${n[1]}`;
    else if ((n = /^commits\/([0-9a-f]{7,40})$/.exec(rest))) page = `${at}/commit/${n[1]}`;
    else if ((n = /^discussions\/(\d+)$/.exec(rest))) page = `${at}/discussions/${n[1]}`;
    else if (/^releases\/\d+$/.test(rest)) page = `${at}/releases`;
    if (page) {
      const latest = api(t.subject.latest_comment_url);
      const lm = latest ? REPO_PATH.exec(latest.pathname) : null;
      const sameRepo = !!lm && lm[1] === m[1] && lm[2] === m[2];
      const c = sameRepo && /^(pulls|issues)\//.test(rest) ? /^(issues|pulls)\/comments\/(\d+)$/.exec(latest!.pathname.slice(lm![0].length)) : null;
      if (c) return `${page}#${c[1] === "pulls" ? "discussion_r" : "issuecomment-"}${c[2]}`;
      return page;
    }
  }
  if (!base) return INBOX_URL;
  if (t.subject?.type === "Discussion") return `${base}/discussions`;
  if (t.subject?.type === "CheckSuite") return `${base}/actions`;
  if (t.subject?.type === "RepositoryVulnerabilityAlert") return `${base}/security`;
  if (t.subject?.type === "Release") return `${base}/releases`;
  return base;
}

function threadItem(t: GhThread, who: Reader): NewItem {
  const [kind, kindLabel] = kindOf(t.reason);
  const repo = t.repository?.full_name ?? null;
  const title = oneLine(t.subject?.title || "(untitled)");
  const type = TYPES[t.subject?.type] ?? t.subject?.type ?? "thread";
  return {
    externalKey: `thread:${t.id}:${t.updated_at}`,
    kind,
    kindLabel,
    accountLabel: who.login,
    authorId: null,
    authorName: null,
    authorEmail: null,
    authorRole: "unknown",
    title,
    text: `${title} (${type}; reason: ${t.reason})`,
    textIsExcerpt: true,
    url: webUrl(t),
    containerId: repo,
    containerName: repo,
    threadKey: `github:${who.login}:${repo ?? "-"}:${t.id}`,
    createdAt: t.updated_at,
  };
}

/** The visible handoff when a read reached its cap: the rest are read in GitHub's own inbox. */
function overflowItem(oldestListed: GithubCursorPoint, who: Reader): NewItem {
  return {
    externalKey: `overflow:${oldestListed.updatedAt}:${oldestListed.id}`,
    kind: "overflow",
    kindLabel: "has more unread",
    accountLabel: who.login,
    authorId: null,
    authorName: "GitHub",
    authorEmail: null,
    authorRole: "unknown",
    title: "More unread on GitHub",
    text: `more unread notifications than onetray lists at once (${READ_CAP}) - open GitHub's inbox for the rest`,
    textIsExcerpt: false,
    url: INBOX_URL,
    containerId: null,
    containerName: null,
    threadKey: `github:${who.login}:-:overflow`,
    createdAt: oldestListed.updatedAt,
  };
}

const pointOf = (t: GhThread): GithubCursorPoint => ({ updatedAt: t.updated_at, id: String(t.id) });
const compareIds = (a: string, b: string): number => {
  const left = a.replace(/^0+(?=\d)/, "");
  const right = b.replace(/^0+(?=\d)/, "");
  return left.length - right.length || left.localeCompare(right);
};
const comparePoints = (a: GithubCursorPoint, b: GithubCursorPoint): number => a.updatedAt.localeCompare(b.updatedAt) || compareIds(a.id, b.id);
const laterPoint = (a: GithubCursorPoint | undefined, b: GithubCursorPoint | undefined): GithubCursorPoint | undefined =>
  !a ? b : !b ? a : comparePoints(a, b) >= 0 ? a : b;
const earlierPoint = (a: GithubCursorPoint | undefined, b: GithubCursorPoint | undefined): GithubCursorPoint | undefined =>
  !a ? b : !b ? a : comparePoints(a, b) <= 0 ? a : b;

/**
 * One read of the owner's unread notifications. The first page is conditional on the last Last-Modified, so an
 * unchanged inbox answers 304 and reads nothing more. The first read lists at most READ_CAP threads. Later reads
 * continue across polls when the request budget cannot reach the saved cursor in one pass.
 */
export async function readNotifications(api: GithubApi, who: Reader, cursor: GithubCursor): Promise<GithubRead> {
  const initial = cursor.initialized !== true && !cursor.newest;
  let page = await api.notifications(cursor.catchup?.next ?? NOTIFICATIONS_URL, cursor.catchup || initial ? null : cursor.lastModified ?? null);
  if (page.notModified) return { items: [], cursor, pollInterval: page.pollInterval, notModified: true };

  if (cursor.catchup && cursor.catchup.lastModified && page.lastModified && page.lastModified !== cursor.catchup.lastModified) {
    page = await api.notifications(NOTIFICATIONS_URL);
  }
  const first = page;
  const stop = cursor.catchup?.stop ?? cursor.newest ?? { updatedAt: "", id: "" };
  const fetched: GhThread[] = [];
  let complete = false;
  let nextPage = page.next;
  for (;;) {
    const valid = page.threads.filter((t) => t.unread !== false && typeof t.updated_at === "string" && t.id != null);
    fetched.push(...valid);
    const passedStop = !!stop && valid.some((t) => t.updated_at < stop.updatedAt);
    if (!page.next || passedStop) {
      complete = true;
      nextPage = page.next;
      break;
    }
    if (initial && fetched.length >= READ_CAP) {
      nextPage = page.next;
      break;
    }
    if (api.remaining() <= 0) {
      nextPage = page.next;
      break;
    }
    page = await api.notifications(page.next);
    nextPage = page.next;
  }

  fetched.sort((a, b) => comparePoints(pointOf(b), pointOf(a)));
  if (initial) {
    const listed = fetched.slice(0, READ_CAP);
    const items = listed.map((t) => threadItem(t, who));
    const next: GithubCursor = { initialized: true };
    if (first.lastModified) next.lastModified = first.lastModified;
    if (listed.length) {
      next.newest = pointOf(listed[0]!);
      if (nextPage || fetched.length > READ_CAP) {
        next.floor = pointOf(listed[listed.length - 1]!);
        items.push(overflowItem(next.floor, who));
      }
    }
    return { items, cursor: next, pollInterval: first.pollInterval, notModified: false };
  }

  const coveredNewest = cursor.catchup?.newest;
  const coveredThrough = cursor.catchup?.through;
  const candidates = fetched.filter((t) => {
    const point = pointOf(t);
    if (!stop || comparePoints(point, stop) <= 0) return false;
    if (!coveredNewest || !coveredThrough) return true;
    return comparePoints(point, coveredNewest) > 0 || comparePoints(point, coveredThrough) < 0;
  });
  const items = candidates.map((t) => threadItem(t, who));
  const newest = candidates.reduce<GithubCursorPoint | undefined>((value, t) => laterPoint(value, pointOf(t)), coveredNewest ?? cursor.newest);
  const through = candidates.reduce<GithubCursorPoint | undefined>((value, t) => earlierPoint(value, pointOf(t)), coveredThrough);
  const next: GithubCursor = { ...cursor };

  if (complete) {
    if (newest) next.newest = newest;
    delete next.catchup;
    if (first.lastModified) next.lastModified = first.lastModified;
    else delete next.lastModified;
  } else if (nextPage && stop && newest && through) {
    next.catchup = { stop, newest, through, next: nextPage, lastModified: first.lastModified };
    delete next.lastModified;
  }
  return { items, cursor: next, pollInterval: first.pollInterval, notModified: false };
}
