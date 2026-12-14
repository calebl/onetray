/**
 * The Basecamp source's rules (docs/onetray.md "The Basecamp source"), ported from basecamp-mate's
 * docs/notifications.md and tests/test_notifications.py: cursors per notification, a thread read per changed
 * notification, the first read at the notification's anchor, the owner's own entries read past, a failed read
 * keeping the cursor.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { BasecampApi, retryAfterSeconds } from "../src/basecamp/api";
import { parseReading, readSeat, type Seat, type SeatState } from "../src/basecamp/reader";
import type { BcReading } from "../src/basecamp/types";
import { htmlToText } from "../src/util";
import { ACCOUNT, AGENT, APP, CLIENT, comment, FakeBasecamp, HREF, JANE, line, MENTION_OWNER, note, OWNER, PROJECT } from "./fake-basecamp";

const seat: Seat = { accountId: ACCOUNT, name: "Honcho Design", href: HREF, personId: OWNER.id, personSgid: "sgid-owner" };
const opts = { agentEmails: ["agent@example.com"] };

let bc: FakeBasecamp;
let state: SeatState;

async function read(budget = 40) {
  const api = new BasecampApi("tok", "onetray-test (test@example.com)", budget, bc.fetch);
  const r = await readSeat(api, seat, state, opts);
  state = r.state;
  return r;
}

function threadCalls() {
  return bc.calls.filter((c) => c.includes("/comments.json") || c.includes("/lines.json"));
}

beforeEach(() => {
  bc = new FakeBasecamp();
  state = {};
});

describe("parseReading", () => {
  it("takes Basecamp bucket, recording, anchor and path fields from literal API payloads", () => {
    const todo = {
      id: 5,
      subscription_url: "https://3.basecampapi.com/12345/buckets/98765/recordings/40/subscription.json",
      readable_identifier: "Z2lkOi8vYmMzL1JlY29yZGluZy80MQ==",
      app_url: "https://3.basecamp.com/12345/buckets/98765/todos/40#__recording_41",
    } satisfies BcReading;
    const chat = {
      id: 6,
      section: "chats",
      subscription_url: "https://3.basecampapi.com/12345/buckets/555/recordings/77/subscription.json",
      readable_identifier: "Z2lkOi8vYmMzL1JlY29yZGluZy85",
      app_url: "https://3.basecamp.com/12345/buckets/555/chats/77@9",
    } satisfies BcReading;
    const ping = {
      id: 7,
      section: "pings",
      subscription_url: "https://3.basecampapi.com/12345/buckets/555/recordings/88/subscription.json",
      readable_identifier: "",
      app_url: "https://3.basecamp.com/12345/circles/555",
    } satisfies BcReading;
    const fallback = {
      id: 8,
      subscription_url: "https://3.basecampapi.com/12345/buckets/98765/recordings/40/subscription.json",
      readable_identifier: "not-base64",
      app_url: "https://3.basecamp.com/12345/buckets/98765/todos/40#__recording_42",
    } satisfies BcReading;

    expect(parseReading(todo)).toEqual({ bucket: "98765", thread: 40, anchor: 41, path: "todos" });
    expect(parseReading(chat)).toEqual({ bucket: "555", thread: 77, anchor: 9, path: "chats" });
    expect(parseReading(ping)).toEqual({ bucket: "555", thread: 88, anchor: null, path: "circles" });
    expect(parseReading(fallback)).toEqual({ bucket: "98765", thread: 40, anchor: 42, path: "todos" });
  });
});

describe("the first read", () => {
  it("lists unread notifications only, one item per unread comment from the anchor on", async () => {
    bc.reads = [note(1, { thread: 10, unread: false })];
    bc.unreads = [note(2, { thread: 20, anchor: 22 }), note(3, { type: "Assignment", thread: 30, path: "todos", title: "Ship the deck" })];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(22, { parent: 20, content: "<p>first unread</p>" }), comment(23, { parent: 20, who: OWNER }), comment(24, { parent: 20 })]);
    const r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["comment:22", "comment:24", "reading:3:2026-12-10T10:00:01.000Z"]);
    expect(r.items[0]).toMatchObject({ kind: "comment", text: "first unread", textIsExcerpt: false, authorName: "Jane Doe", authorRole: "team", accountLabel: "Honcho Design" });
    expect(r.items[2]).toMatchObject({ kind: "assignment", kindLabel: "assigned you", title: "Ship the deck", textIsExcerpt: true });
    expect(threadCalls()).toHaveLength(1); // the read notification's thread is not read
    expect(state.readings).toEqual({ "2": "2026-12-10T10:00:01.000Z", "3": "2026-12-10T10:00:01.000Z" });
    expect(state.threads).toEqual({ [`${PROJECT}:20`]: 24 });
  });

  it("never lists the account's read history, though Basecamp keeps unread_at on read notifications", async () => {
    // Basecamp's own shape for a read notification: unread_at still set, read_at after it.
    const readAssignment = { ...note(1, { type: "Assignment", unread: false }), unread_at: "2026-12-10T10:00:01.000Z", read_at: "2026-12-10T10:05:00.000Z" };
    expect(readAssignment.unread_at).toBeTruthy();
    bc.reads = [readAssignment, note(2, { thread: 20, anchor: 21, unread: false }), note(3, { type: "Chat", thread: 77, path: "chats", section: "chats", unread: false })];
    bc.setComments(20, [comment(21, { parent: 20 })]);
    bc.setLines(77, [line(101)]);
    let r = await read();
    expect(r.items).toEqual([]);
    expect(threadCalls()).toEqual([]);
    r = await read(); // and not on any later read either
    expect(r.items).toEqual([]);
    expect(threadCalls()).toEqual([]);
  });

  it("uses unread_count before the anchor on a first comment read", async () => {
    bc.unreads = [note(2, { thread: 20, anchor: 23, unreadCount: 2 })];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(22, { parent: 20 }), comment(23, { parent: 20 })]);
    const r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["comment:22", "comment:23"]);
  });

  it("does not treat a truncated comment prefix as unread when it never reaches the anchor", async () => {
    bc.pageSize = 1;
    bc.unreads = [note(2, { thread: 20, anchor: 1000, unreadCount: 2 })];
    bc.setComments(20, Array.from({ length: 21 }, (_, i) => comment(i + 1, { parent: 20 })));
    const r = await read();
    expect(r.items.map((item) => [item.externalKey, item.kind])).toEqual([
      ["reading:2:2026-12-10T10:00:01.000Z", "comment"],
      [`thread-overflow:${PROJECT}:20:2026-12-10T10:00:01.000Z`, "thread-overflow"],
    ]);
    expect(threadCalls()).toHaveLength(20);
  });

  it("starts at when the notification became unread when it names no comment", async () => {
    bc.unreads = [note(2, { thread: 20, anchor: null, at: "2026-12-10T10:00:00.000Z" })];
    bc.setComments(20, [
      comment(21, { parent: 20, at: "2026-12-09T08:00:00.000Z" }), // history
      comment(22, { parent: 20, at: "2026-12-10T09:59:30.000Z" }), // within the 60-second slack
    ]);
    const r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["comment:22"]);
  });
});

describe("later reads", () => {
  beforeEach(async () => {
    bc.unreads = [note(2, { thread: 20, anchor: 21 })];
    bc.setComments(20, [comment(21, { parent: 20 })]);
    await read();
    bc.calls = [];
  });

  it("read nothing again for an unchanged notification", async () => {
    const r = await read();
    expect(r.items).toEqual([]);
    expect(threadCalls()).toEqual([]);
  });

  it("list only the new comments when the notification moves", async () => {
    bc.unreads = [note(2, { thread: 20, anchor: 21, at: "2026-12-10T11:00:00.000Z" })];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(25, { parent: 20, who: CLIENT }), comment(26, { parent: 20, who: AGENT })]);
    const r = await read();
    expect(r.items.map((i) => [i.externalKey, i.authorRole])).toEqual([
      ["comment:25", "client"],
      ["comment:26", "agent"],
    ]);
    expect(state.threads![`${PROJECT}:20`]).toBe(26);
  });

  it("uses the saved cursor when a changed notification anchors its newest unread comment", async () => {
    state.threads![`${PROJECT}:20`] = 21;
    bc.unreads = [note(2, { thread: 20, anchor: 23, unreadCount: 2, at: "2026-12-10T11:00:00.000Z" })];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(22, { parent: 20 }), comment(23, { parent: 20 })]);
    const r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["comment:22", "comment:23"]);
  });

  it("a mention notification names a comment already listed: the same key, now a mention", async () => {
    bc.unreads = [note(2, { thread: 20, anchor: 21 }), note(3, { type: "Mention", section: "mentions", thread: 20, anchor: 21, at: "2026-12-10T11:00:00.000Z" })];
    const r = await read();
    expect(r.items.map((i) => [i.externalKey, i.kind])).toEqual([["comment:21", "mention"]]);
  });

  it("a comment that @mentions the owner is a mention", async () => {
    bc.unreads = [note(2, { thread: 20, anchor: 21, at: "2026-12-10T11:00:00.000Z" })];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(27, { parent: 20, content: `<div>${MENTION_OWNER} can you look?</div>` })]);
    const r = await read();
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ externalKey: "comment:27", kind: "mention", kindLabel: "mentioned you", text: "@Owner can you look?" });
  });

  it("a failed thread read keeps the notification's cursor and the next read retries", async () => {
    bc.unreads = [note(2, { thread: 20, anchor: 21, at: "2026-12-10T11:00:00.000Z" })];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(28, { parent: 20 })]);
    bc.fail.add("/recordings/20/comments.json");
    let r = await read();
    expect(r.items).toEqual([]);
    expect(r.failed[0]).toContain("HTTP 500");
    expect(state.readings!["2"]).toBe("2026-12-10T10:00:01.000Z");
    bc.fail.clear();
    r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["comment:28"]);
  });

  it("skip notifications that arrived and were read in Basecamp between polls", async () => {
    state.readAt = "2026-12-10T10:30:00.000Z";
    bc.unreads = [];
    bc.reads = [
      note(3, { type: "Assignment", thread: 30, unread: false, at: "2026-12-10T11:00:00.000Z", title: "Ship the deck" }),
      note(4, { thread: 40, anchor: 41, unread: false, at: "2026-12-10T11:01:00.000Z" }),
    ];
    bc.setComments(40, [comment(41, { parent: 40, at: "2026-12-10T11:00:30.000Z" })]);
    const r = await read();
    expect(r.items).toEqual([]);
    expect(threadCalls()).toEqual([]);
  });

  it("a notification the owner read in Basecamp lists nothing, and lists again once it is unread again", async () => {
    bc.unreads = [];
    bc.reads = [note(2, { thread: 20, anchor: 21, unread: false, at: "2026-12-10T11:00:00.000Z" })];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(29, { parent: 20 })]);
    let r = await read();
    expect(r.items).toEqual([]);
    bc.reads = [];
    bc.unreads = [note(2, { thread: 20, anchor: 30, at: "2026-12-10T12:00:00.000Z" })];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(29, { parent: 20 }), comment(30, { parent: 20 })]);
    r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["comment:30"]);
  });

  it("uses first-read semantics when a sibling unread notification keeps the thread cursor", async () => {
    state = {};
    bc.unreads = [note(2, { thread: 20, anchor: 21 }), note(3, { thread: 20, anchor: 21 })];
    bc.setComments(20, [comment(21, { parent: 20 })]);
    await read();

    bc.unreads = [note(3, { thread: 20, anchor: 21 })];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(29, { parent: 20 })]);
    let r = await read();
    expect(r.items).toEqual([]);

    bc.unreads = [note(3, { thread: 20, anchor: 21 }), note(2, { thread: 20, anchor: 30, at: "2026-12-10T12:00:00.000Z" })];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(29, { parent: 20 }), comment(30, { parent: 20 })]);
    r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["comment:30"]);
  });
});

describe("chats and Pings", () => {
  it("lists each new Campfire line by someone else, newest pages followed only as far as the cursor", async () => {
    bc.unreads = [note(5, { type: "Chat", thread: 77, anchor: 102, path: "chats", section: "chats", title: "Campfire" })];
    bc.setLines(77, [line(101), line(102), line(103, { who: OWNER }), line(104, { content: "<div>ship it?</div>" })]);
    let r = await read();
    expect(r.items.map((i) => [i.externalKey, i.kind, i.title])).toEqual([
      ["line:102", "chat", "Campfire"],
      ["line:104", "chat", "Campfire"],
    ]);
    bc.unreads = [note(5, { type: "Chat", thread: 77, anchor: 105, path: "chats", section: "chats", at: "2026-12-10T11:00:00.000Z" })];
    bc.setLines(77, [101, 102, 103, 104, 105, 106, 107].map((id) => line(id)));
    bc.pageSize = 2;
    bc.calls = [];
    r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["line:105", "line:106", "line:107"]);
    expect(threadCalls()).toHaveLength(2); // page 1 (107, 106), then page 2 (105, 104) reaches the cursor
  });

  it("uses unread_count before the anchor on a first chat read", async () => {
    bc.pageSize = 1;
    bc.unreads = [note(5, { type: "Chat", thread: 77, anchor: 103, unreadCount: 2, path: "chats", section: "chats" })];
    bc.setLines(77, [line(101), line(102), line(103)]);
    const r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["line:102", "line:103"]);
  });

  it("fetches a separate range for a first-read sibling chat notification", async () => {
    bc.pageSize = 2;
    state = {
      readings: { "5": "2026-12-10T10:00:00.000Z" },
      threads: { [`${PROJECT}:77`]: 200 },
      readAt: "2026-12-10T10:00:00.000Z",
    };
    bc.unreads = [
      note(5, { type: "Chat", thread: 77, anchor: 250, path: "chats", section: "chats", at: "2026-12-10T11:00:00.000Z" }),
      note(6, { type: "Chat", thread: 77, anchor: 150, path: "chats", section: "chats", at: "2026-12-10T12:00:00.000Z" }),
    ];
    bc.setLines(77, [150, 175, 200, 225, 250].map((id) => line(id)));

    const r = await read();

    expect(r.items.map((i) => i.externalKey)).toEqual([
      "line:225",
      "line:250",
      "line:150",
      "line:175",
      "line:200",
      "line:225",
      "line:250",
    ]);
  });

  it("reads every page of an unanchored unread chat", async () => {
    bc.pageSize = 2;
    bc.unreads = [note(5, { type: "Chat", thread: 77, anchor: null, path: "chats", section: "chats", title: "Campfire", at: "2026-12-10T10:00:00.000Z" })];
    bc.setLines(77, [101, 102, 103, 104, 105].map((id) => line(id, { at: "2026-12-10T10:01:00.000Z" })));
    const r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["line:101", "line:102", "line:103", "line:104", "line:105"]);
    expect(threadCalls()).toHaveLength(3);
  });

  it("lists fetched chat lines and a Basecamp handoff when the page cap is reached", async () => {
    bc.unreads = [note(5, { type: "Chat", thread: 77, anchor: 100, path: "chats", section: "chats", title: "Campfire" })];
    bc.setLines(77, [line(100)]);
    await read();
    bc.pageSize = 2;
    bc.unreads = [note(5, { type: "Chat", thread: 77, anchor: 101, path: "chats", section: "chats", title: "Campfire", at: "2026-12-10T11:00:00.000Z" })];
    bc.setLines(77, Array.from({ length: 10 }, (_, i) => line(101 + i)));
    const r = await read();
    expect(r.items.slice(0, -1).map((i) => i.externalKey)).toEqual(["line:103", "line:104", "line:105", "line:106", "line:107", "line:108", "line:109", "line:110"]);
    expect(r.items.at(-1)).toMatchObject({
      kind: "thread-overflow",
      text: "more in this thread than onetray read - open in Basecamp",
      url: expect.stringContaining("/chats/77"),
    });
    expect(r.pending).toBe(0);
    expect(r.failed).toEqual([]);
    expect(state.threads![`${PROJECT}:77`]).toBe(110);
  });

  it("a Ping line is a ping", async () => {
    bc.unreads = [note(6, { type: "Chat", thread: 88, anchor: 201, path: "circles", section: "pings", bucket: 555, title: "Jane Doe" })];
    bc.setLines(88, [line(201, { chat: 88 })], 555);
    const r = await read();
    expect(r.items[0]).toMatchObject({ externalKey: "line:201", kind: "ping", kindLabel: "wrote in a Ping", containerId: "555" });
  });
});

describe("limits and edges", () => {
  it("parses both standard Retry-After forms", () => {
    expect(retryAfterSeconds("120", 0)).toBe(120);
    expect(retryAfterSeconds("Thu, 01 Jan 1970 00:02:00 GMT", 0)).toBe(120);
    expect(retryAfterSeconds("later", 0)).toBeNull();
  });

  it("never sends bearer tokens outside Basecamp API endpoints", async () => {
    const sent: string[] = [];
    const api = new BasecampApi("secret-token", "onetray-test (test@example.com)", 10, async (url) => {
      sent.push(url);
      return Response.json({});
    });
    await expect(api.get("https://evil.example/profile.json")).rejects.toThrow(/refused outside Basecamp/);
    await expect(api.get("http://3.basecampapi.com/1/my/profile.json")).rejects.toThrow(/refused outside Basecamp/);
    await expect(api.get("https://launchpad.37signals.com/steal")).rejects.toThrow(/refused outside Basecamp/);
    expect(sent).toEqual([]);
  });

  it("refuses pagination links that leave the API origin", async () => {
    const sent: string[] = [];
    const api = new BasecampApi("secret-token", "onetray-test (test@example.com)", 10, async (url) => {
      sent.push(url);
      return Response.json([], { headers: { link: '<https://evil.example/next>; rel="next"' } });
    });
    await expect(api.all("https://3.basecampapi.com/1/projects.json")).rejects.toThrow(/pagination left Basecamp origin/);
    expect(sent).toEqual(["https://3.basecampapi.com/1/projects.json"]);
  });

  it("Basecamp's own notifications are ignored", async () => {
    bc.unreads = [note(1, { type: "BoostReport" }), note(2, { type: "Bulletin" }), note(3, { type: "Onboarding" })];
    const r = await read();
    expect(r.items).toEqual([]);
  });

  it("bubble-up readings are ignored without fetching their threads", async () => {
    bc.unreads = [note(4, { section: "bubbles", thread: 40, anchor: 41 })];
    bc.setComments(40, [comment(41, { parent: 40 })]);
    const r = await read();
    expect(r.items).toEqual([]);
    expect(threadCalls()).toEqual([]);
    expect(state.readings).toEqual({ "4": "2026-12-10T10:00:01.000Z" });
  });

  it("an unread notification whose thread shows nothing new is still listed once", async () => {
    bc.unreads = [note(2, { thread: 20, anchor: 99 })];
    bc.setComments(20, []); // the comment was removed
    let r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["reading:2:2026-12-10T10:00:01.000Z"]);
    r = await read();
    expect(r.items).toEqual([]);
  });

  it("stops reading threads when the request budget runs low and leaves the rest for the next read", async () => {
    bc.unreads = [1, 2, 3, 4].map((n) => note(n, { thread: 10 * n, anchor: 10 * n + 1 }));
    for (const n of [1, 2, 3, 4]) bc.setComments(10 * n, [comment(10 * n + 1, { parent: 10 * n })]);
    let r = await read(5); // readings, then 2 threads, then fewer than the 3-request reserve remain
    expect(r.items).toHaveLength(2);
    expect(r.pending).toBe(2);
    expect(Object.keys(state.readings!)).toHaveLength(2);
    expect(state.readAt).toEqual(expect.any(String));
    expect(state.pendingReadings).toEqual(["3", "4"]);
    r = await read(40);
    expect(r.items.map((i) => i.externalKey)).toEqual(["comment:31", "comment:41"]);
    expect(state.pendingReadings).toBeUndefined();
  });

  it("retries a failed first thread read while the notification stays unread", async () => {
    bc.unreads = [note(2, { thread: 20, anchor: 21 })];
    bc.setComments(20, [comment(21, { parent: 20 })]);
    bc.fail.add("/recordings/20/comments.json");
    let r = await read();
    expect(r.pending).toBe(1);
    expect(state.pendingReadings).toEqual(["2"]);
    bc.fail.clear();
    r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["comment:21"]);
    expect(state.pendingReadings).toBeUndefined();
  });

  it("drops a pending notification once it is read in Basecamp", async () => {
    bc.unreads = [note(2, { thread: 20, anchor: 21 })];
    bc.setComments(20, [comment(21, { parent: 20 })]);
    bc.fail.add("/recordings/20/comments.json");
    await read();
    expect(state.pendingReadings).toEqual(["2"]);
    bc.fail.clear();
    bc.unreads = [];
    bc.reads = [note(2, { thread: 20, anchor: 21, unread: false })];
    const r = await read();
    expect(r.items).toEqual([]);
    expect(threadCalls()).toHaveLength(1); // only the failed first attempt
    expect(state.pendingReadings).toBeUndefined();
  });

  it("reads every page of a long thread", async () => {
    bc.pageSize = 2;
    bc.unreads = [note(2, { thread: 20, anchor: 25 })];
    bc.setComments(20, [21, 22, 23, 24, 25].map((id) => comment(id, { parent: 20 })));
    const r = await read();
    expect(r.items.map((i) => i.externalKey)).toEqual(["comment:25"]);
  });

  it("lists fetched comments and a Basecamp handoff when the page cap is reached", async () => {
    bc.unreads = [note(2, { thread: 20, anchor: 100 })];
    bc.setComments(20, [comment(100, { parent: 20 })]);
    await read();
    bc.pageSize = 1;
    bc.unreads = [note(2, { thread: 20, anchor: 101, at: "2026-12-10T11:00:00.000Z" })];
    bc.setComments(20, Array.from({ length: 22 }, (_, i) => comment(101 + i, { parent: 20 })));
    const r = await read();
    expect(r.items.slice(0, -1).map((i) => i.externalKey)).toEqual(Array.from({ length: 20 }, (_, i) => `comment:${101 + i}`));
    expect(r.items.at(-1)).toMatchObject({
      kind: "thread-overflow",
      text: "more in this thread than onetray read - open in Basecamp",
      url: expect.stringContaining("/todos/20"),
    });
    expect(r.pending).toBe(0);
    expect(r.failed).toEqual([]);
    expect(state.threads![`${PROJECT}:20`]).toBe(120);
  });

  it("sends Basecamp a User-Agent", async () => {
    bc.unreads = [];
    await expect(read()).resolves.toBeTruthy(); // the fake answers 400 without one
  });

  it("people outside the team and agent seats are labelled", async () => {
    bc.unreads = [note(1, { type: "Assignment", who: AGENT }), note(2, { type: "Assignment", who: CLIENT, thread: 2 }), note(3, { type: "Assignment", who: JANE, thread: 3 })];
    const r = await read();
    expect(r.items.map((i) => i.authorRole)).toEqual(["agent", "client", "team"]);
  });
});

describe("htmlToText", () => {
  it("renders rich text as text, never HTML", () => {
    expect(htmlToText("<div>Hi <strong>there</strong><br>next &amp; last</div><ul><li>a</li><li>b</li></ul>")).toBe("Hi there\nnext & last\n- a\n- b");
    expect(htmlToText(`<p>${MENTION_OWNER} look</p><script>alert(1)</script>`)).toBe("@Owner look\nalert(1)");
  });

  it("preserves invalid numeric entities and decodes valid code points", () => {
    expect(htmlToText("bad &#999999999; &#x110000; &#xD800; ok &#128512;")).toBe("bad &#999999999; &#x110000; &#xD800; ok 😀");
  });
});
