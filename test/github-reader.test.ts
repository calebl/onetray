/**
 * The GitHub source's rules (docs/onetray.md "The GitHub source"): unread threads only, one item per thread
 * activity, a conditional first page that answers 304 when nothing changed, GitHub's poll interval, the read cap
 * with its handoff, and the web link built from the API URL. Every call goes to test/fake-github.ts.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { GithubApi, GithubError } from "../src/github/api";
import { exactScopes, grantedScopes } from "../src/github/oauth";
import { kindOf, readNotifications, READ_CAP, webUrl, type GithubCursor } from "../src/github/reader";
import { FakeGithub, REPO, thread, threads } from "./fake-github";

const who = { login: "octo-owner" };
let gh: FakeGithub;
let cursor: GithubCursor;

async function read(budget = 5) {
  const api = new GithubApi("gho_test", "onetray-test", budget, gh.fetch);
  const r = await readNotifications(api, who, cursor);
  cursor = r.cursor;
  return r;
}

const notificationCalls = () => gh.calls.filter((c) => c.includes("/notifications"));

beforeEach(() => {
  gh = new FakeGithub();
  cursor = {};
});

describe("reading unread notifications", () => {
  it("lists each unread thread as one excerpt item with its repository, thread key and link", async () => {
    gh.threads = [thread(11, { reason: "mention", title: "Fix the login bug", type: "Issue", number: 7, at: "2026-12-16T10:05:00Z" })];
    const r = await read();
    expect(r.items).toEqual([
      {
        externalKey: "thread:11:2026-12-16T10:05:00Z",
        kind: "mention",
        kindLabel: "mentioned you",
        accountLabel: "octo-owner",
        authorId: null,
        authorName: null,
        authorEmail: null,
        authorRole: "unknown",
        title: "Fix the login bug",
        text: "Fix the login bug (issue; reason: mention)",
        textIsExcerpt: true,
        url: "https://github.com/acme/widgets/issues/7",
        containerId: REPO,
        containerName: REPO,
        threadKey: "github:octo-owner:acme/widgets:11",
        createdAt: "2026-12-16T10:05:00Z",
      },
    ]);
    expect(notificationCalls()).toEqual(["GET api.github.com/notifications?all=false&per_page=50"]);
  });

  it("asks only for unread threads and never lists one GitHub marks read", async () => {
    gh.threads = [thread(1), thread(2, { unread: false })];
    const r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["thread:1:2026-12-16T10:00:00Z"]);
    expect(gh.calls.every((c) => c.includes("all=false") || !c.includes("/notifications"))).toBe(true);
  });

  it("takes the kind from the reason", () => {
    expect(kindOf("review_requested")).toEqual(["review", "requested your review"]);
    expect(kindOf("assign")).toEqual(["assignment", "assigned you"]);
    expect(kindOf("team_mention")).toEqual(["team-mention", "mentioned your team"]);
    expect(kindOf("something_new")).toEqual(["notification", "notified you"]);
  });
});

describe("conditional reads and GitHub's poll interval", () => {
  it("sends Last-Modified back as If-Modified-Since and lists nothing on 304", async () => {
    gh.threads = [thread(1)];
    expect((await read()).items).toHaveLength(1);
    const saved = { ...cursor };
    expect(saved.lastModified).toBe(gh.lastModified);
    const r = await read();
    expect(r.notModified).toBe(true);
    expect(r.items).toEqual([]);
    expect(cursor).toEqual(saved);
    expect(gh.conditional).toEqual(["", saved.lastModified]);
  });

  it("reads again once the list changes", async () => {
    gh.threads = [thread(1, { at: "2026-12-16T10:00:00Z" })];
    await read();
    gh.threads = [thread(2, { at: "2026-12-16T10:10:00Z" }), thread(1, { at: "2026-12-16T10:00:00Z" })];
    const r = await read();
    expect(r.notModified).toBe(false);
    expect(r.items.map((i) => i.externalKey)).toContain("thread:2:2026-12-16T10:10:00Z");
  });

  it("reports X-Poll-Interval on a full answer and on a 304", async () => {
    gh.threads = [thread(1)];
    gh.pollInterval = 90;
    expect((await read()).pollInterval).toBe(90);
    gh.pollInterval = 120;
    expect((await read()).pollInterval).toBe(120);
    gh.pollInterval = null;
    expect((await read()).pollInterval).toBeNull();
  });
});

describe("thread activity", () => {
  it("a thread that turns unread again after new activity arrives as a new item", async () => {
    gh.threads = [thread(5, { at: "2026-12-16T10:00:00Z" })];
    const first = await read();
    gh.threads = []; // the owner read it on GitHub
    expect((await read()).items).toEqual([]);
    gh.threads = [thread(5, { at: "2026-12-16T11:30:00Z", reason: "comment" })];
    const again = await read();
    expect(first.items.map((i) => i.externalKey)).toEqual(["thread:5:2026-12-16T10:00:00Z"]);
    expect(again.items.map((i) => [i.externalKey, i.threadKey])).toEqual([["thread:5:2026-12-16T11:30:00Z", "github:octo-owner:acme/widgets:5"]]);
  });

  it("orders same-second thread ids numerically across a digit-width rollover", async () => {
    const at = "2026-12-16T10:00:00Z";
    gh.threads = [thread(999, { at })];
    await read();
    gh.threads = [thread(1000, { at }), thread(999, { at })];
    expect((await read()).items.map((i) => i.externalKey)).toEqual([`thread:1000:${at}`]);
  });
});

describe("the read cap", () => {
  it("lists only the newest 100 unread on the first read, with a handoff to GitHub's inbox", async () => {
    gh.threads = threads(130);
    const r = await read();
    expect(notificationCalls()).toHaveLength(2);
    const listed = r.items.filter((i) => i.kind !== "overflow");
    expect(listed).toHaveLength(READ_CAP);
    expect(listed[0]!.externalKey).toBe("thread:1:2026-12-16T12:00:00Z");
    expect(listed.at(-1)!.externalKey).toMatch(/^thread:100:/);
    const handoff = r.items.find((i) => i.kind === "overflow")!;
    expect(handoff).toMatchObject({ title: "More unread on GitHub", url: "https://github.com/notifications", createdAt: listed.at(-1)!.createdAt });
    expect(cursor.floor).toEqual({ updatedAt: listed.at(-1)!.createdAt, id: "100" });
  });

  it("never lists the threads handed off to GitHub on a later read", async () => {
    gh.threads = threads(130);
    await read();
    gh.threads = [thread(500, { at: "2026-12-16T13:00:00Z" }), ...threads(130).slice(90)];
    const r = await read();
    expect(notificationCalls()).toHaveLength(3);
    expect(r.items.map((i) => i.externalKey)).toEqual(["thread:500:2026-12-16T13:00:00Z"]);
  });

  it("keeps the first-sync handoff tie-safe when threads share updated_at", async () => {
    const at = "2026-12-16T12:00:00Z";
    gh.threads = Array.from({ length: 101 }, (_, i) => thread(901 + i, { at }));
    const first = await read();
    expect(first.items.filter((i) => i.kind !== "overflow")).toHaveLength(100);
    expect(cursor.floor).toEqual({ updatedAt: at, id: "902" });

    gh.threads = [thread(1002, { at }), ...gh.threads];
    const later = await read();
    expect(later.items.map((i) => i.externalKey)).toEqual([`thread:1002:${at}`]);
  });

  it("delivers a later 130-thread burst across bounded reads without skips or repeats", async () => {
    gh.threads = [thread(1, { at: "2026-12-16T10:00:00Z" })];
    await read(2);
    gh.threads = [...threads(130, "2026-12-16T14:00:00Z", 1000), thread(1, { at: "2026-12-16T10:00:00Z" })];

    const first = await read(2);
    expect(first.items).toHaveLength(100);
    expect(first.items.some((i) => i.kind === "overflow")).toBe(false);
    expect(cursor.catchup).toBeDefined();

    const second = await read(2);
    expect(second.items).toHaveLength(30);
    expect(cursor.catchup).toBeUndefined();
    const keys = [...first.items, ...second.items].map((i) => i.externalKey);
    expect(new Set(keys).size).toBe(130);
    expect(keys).toContain("thread:1000:2026-12-16T14:00:00Z");
    expect(keys).toContain("thread:1129:2026-12-16T11:51:00Z");
    expect(notificationCalls()).toHaveLength(4);
  });

  it("stops paging once it reaches activity it already read", async () => {
    gh.threads = threads(60);
    await read();
    expect(notificationCalls()).toHaveLength(2);
    gh.threads = [thread(900, { at: "2026-12-16T14:00:00Z" }), ...threads(60)];
    gh.calls = [];
    await read();
    expect(notificationCalls()).toHaveLength(1);
  });

  it("adds no handoff when everything unread fits", async () => {
    gh.threads = threads(100);
    const r = await read();
    expect(r.items).toHaveLength(100);
    expect(cursor.floor).toBeUndefined();
  });
});

describe("failures", () => {
  it("a refused read throws with GitHub's status, and a rate limit says when to retry", async () => {
    gh.threads = [thread(1)];
    gh.fail.add("/notifications");
    gh.failStatus = 401;
    await expect(read()).rejects.toMatchObject({ status: 401 });
    gh.failStatus = 403;
    gh.failHeaders = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 120) };
    const limited = await read().catch((e: GithubError) => e);
    expect(limited).toBeInstanceOf(GithubError);
    expect((limited as GithubError).status).toBe(429);
    expect((limited as GithubError).retryAfter).toBeGreaterThan(100);
    expect(cursor).toEqual({});
  });

  it("can only GET from api.github.com", async () => {
    const api = new GithubApi("gho_test", "onetray-test", 5, gh.fetch);
    await expect(api.notifications("https://evil.example/notifications")).rejects.toThrow("refused outside api.github.com");
    expect(gh.calls).toEqual([]);
  });
});

describe("the web link", () => {
  const at = (subjectUrl: string | null, o: Parameters<typeof thread>[1] = {}) => webUrl(thread(1, { subjectUrl, ...o }));

  it("maps the API URL of a pull request, issue, commit, discussion or release to its page on github.com", () => {
    expect(at("https://api.github.com/repos/acme/widgets/pulls/12")).toBe("https://github.com/acme/widgets/pull/12");
    expect(at("https://api.github.com/repos/acme/widgets/issues/7", { type: "Issue" })).toBe("https://github.com/acme/widgets/issues/7");
    expect(at("https://api.github.com/repos/acme/widgets/commits/0123abcd0123abcd0123abcd0123abcd0123abcd", { type: "Commit" })).toBe(
      "https://github.com/acme/widgets/commit/0123abcd0123abcd0123abcd0123abcd0123abcd",
    );
    expect(at("https://api.github.com/repos/acme/widgets/discussions/3", { type: "Discussion" })).toBe("https://github.com/acme/widgets/discussions/3");
    expect(at("https://api.github.com/repos/acme/widgets/releases/99", { type: "Release" })).toBe("https://github.com/acme/widgets/releases");
  });

  it("jumps to the latest comment on an issue or pull request", () => {
    expect(at("https://api.github.com/repos/acme/widgets/pulls/12", { latestCommentUrl: "https://api.github.com/repos/acme/widgets/issues/comments/555" })).toBe(
      "https://github.com/acme/widgets/pull/12#issuecomment-555",
    );
    expect(at("https://api.github.com/repos/acme/widgets/pulls/12", { latestCommentUrl: "https://api.github.com/repos/acme/widgets/pulls/comments/777" })).toBe(
      "https://github.com/acme/widgets/pull/12#discussion_r777",
    );
    expect(at("https://api.github.com/repos/acme/widgets/pulls/12", { latestCommentUrl: "https://api.github.com/repos/other/repo/issues/comments/1" })).toBe(
      "https://github.com/acme/widgets/pull/12",
    );
  });

  it("falls back to the repository's page, then GitHub's inbox, and never links outside github.com", () => {
    expect(at(null, { type: "CheckSuite" })).toBe("https://github.com/acme/widgets/actions");
    expect(at(null, { type: "Discussion" })).toBe("https://github.com/acme/widgets/discussions");
    expect(at(null, { type: "RepositoryVulnerabilityAlert" })).toBe("https://github.com/acme/widgets/security");
    expect(at("https://evil.example/repos/acme/widgets/pulls/12")).toBe("https://github.com/acme/widgets");
    expect(at(null, { repo: "../../evil" })).toBe("https://github.com/notifications");
  });
});

describe("scopes", () => {
  it("accepts exactly notifications and user:email", () => {
    expect(exactScopes("notifications,user:email")).toBe(true);
    expect(exactScopes("user:email,notifications")).toBe(true);
    expect(exactScopes("notifications")).toBe(false);
    expect(exactScopes("notifications,user:email,repo")).toBe(false);
    expect(grantedScopes("repo, notifications")).toEqual(["notifications", "repo"]);
  });
});
