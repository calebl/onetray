/** The tray's storage contract (docs/onetray.md "Items and the ledger"): no duplicates, append-only ledger, verbs. */
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  accountId,
  clearImportedHistoryItems,
  counts,
  defer,
  drop,
  IMPORTED_HISTORY_REASON,
  insertItems,
  itemLedger,
  listItems,
  markDone,
  mute,
  reopenDueAllUsers,
  undo,
  upsertAccount,
} from "../src/db";
import type { NewItem } from "../src/items";
import { bootstrapOwner, isUserId, newUserId, userByEmail, userEmail, userOfAccount } from "../src/users";
import { nowIso } from "../src/util";
import { resetDb } from "./reset";

const U = "owner";
const ACCT = accountId(U, "basecamp", "1");
const GH_ACCT = accountId(U, "github", "owner");

function item(key: string, o: Partial<NewItem> = {}): NewItem {
  return {
    externalKey: key,
    kind: "comment",
    kindLabel: "commented",
    accountLabel: "Honcho Design",
    authorId: "2002",
    authorName: "Jane Doe",
    authorEmail: "jane@corp.example",
    authorRole: "team",
    title: "Re: Launch plan",
    text: "see https://github.com/acme/site/pull/12 and acme/site#13",
    textIsExcerpt: false,
    url: "https://3.basecamp.com/1/buckets/5/todos/20#__recording_21",
    containerId: "5",
    containerName: "Leto",
    threadKey: "basecamp:1:5:20",
    createdAt: "2026-12-10T10:00:00.000Z",
    ...o,
  };
}

async function ids(view: "open" | "deferred" | "processed") {
  return (await listItems(env.DB, U, { view })).map((i) => i.external_key);
}

async function idOf(key: string): Promise<number> {
  const r = await env.DB.prepare("SELECT id FROM items WHERE external_key = ?").bind(key).first<{ id: number }>();
  return r!.id;
}

beforeEach(async () => {
  await resetDb();
  await bootstrapOwner(env.DB, "owner@example.com");
  await upsertAccount(env.DB, U, { id: ACCT, source: "basecamp", identityId: "1", identityName: "Owner", identityEmail: "o@x", label: "Honcho Design", hookPath: "h" });
});

describe("users", () => {
  it("bootstraps the owner once and never rewrites a user's email", async () => {
    expect(await userByEmail(env.DB, "Owner@Example.com")).toEqual({ id: "owner", email: "owner@example.com" });
    expect(await bootstrapOwner(env.DB, "someone@example.com")).toBeNull();
    expect(await userEmail(env.DB, "owner")).toBe("owner@example.com");
    expect(await userByEmail(env.DB, "someone@example.com")).toBeNull();
    const rows = await env.DB.prepare("SELECT id, email FROM users").all();
    expect(rows.results).toEqual([{ id: "owner", email: "owner@example.com" }]);
  });

  it("makes random user ids that can scope an account id", () => {
    const made = Array.from({ length: 50 }, () => newUserId());
    expect(new Set(made).size).toBe(50);
    for (const id of made) {
      expect(id).toMatch(/^u_[0-9a-f]{24}$/);
      expect(id).not.toContain("~");
      expect(isUserId(id)).toBe(true);
      expect(userOfAccount(accountId(id, "basecamp", "1"))).toBe(id);
    }
  });

  it("refuses a user id that cannot scope an account id", () => {
    expect(() => accountId("", "basecamp", "1")).toThrow();
    expect(() => accountId("a~b", "basecamp", "1")).toThrow();
    expect(() => userOfAccount("basecamp-1")).toThrow();
    expect(() => userOfAccount("~basecamp-1")).toThrow();
    expect(userOfAccount("owner~basecamp-1")).toBe("owner");
  });

  it("refuses to store one user's items under another user's account", async () => {
    const other = newUserId();
    await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, 'other@example.com', '2026-12-10T00:00:00.000Z')").bind(other).run();
    await expect(insertItems(env.DB, other, ACCT, "basecamp", [item("comment:21")])).rejects.toThrow(/another user/);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first())!.n).toBe(0);
  });
});

describe("account ownership", () => {
  it("allows two users to connect the same source identity", async () => {
    await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES ('other', 'other@example.com', '2026-12-10T00:00:00.000Z')").run();
    await env.DB
      .prepare(
        "INSERT INTO accounts (id, user_id, source, identity_id, label, status, connected_at) VALUES (?, 'other', 'basecamp', '1', 'Other Basecamp', 'ok', '2026-12-10T00:00:00.000Z')",
      )
      .bind("other~basecamp-1")
      .run();
    const rows = await env.DB.prepare("SELECT user_id, identity_id FROM accounts ORDER BY user_id").all();
    expect(rows.results).toEqual([
      { user_id: "other", identity_id: "1" },
      { user_id: "owner", identity_id: "1" },
    ]);
    await expect(
      env.DB
        .prepare(
          "INSERT INTO accounts (id, user_id, source, identity_id, label, status, connected_at) VALUES ('basecamp-2', 'other', 'basecamp', '2', 'Unscoped', 'ok', '2026-12-10T00:00:00.000Z')",
        )
        .run(),
    ).rejects.toThrow();
  });
});

describe("insertItems", () => {
  it("adds each item once, lists them oldest first, and records links and people for grouping", async () => {
    const r1 = await insertItems(env.DB, U, ACCT, "basecamp", [
      item("comment:22", { createdAt: "2026-12-10T11:00:00.000Z" }),
      item("comment:21", { createdAt: "2026-12-10T09:00:00.000Z" }),
    ]);
    const r2 = await insertItems(env.DB, U, ACCT, "basecamp", [item("comment:21")]);
    expect(r1).toEqual({ added: 2, skipped: 0, upgraded: 0, reopened: 0 });
    expect(r2).toEqual({ added: 0, skipped: 0, upgraded: 0, reopened: 0 });
    expect(await ids("open")).toEqual(["comment:21", "comment:22"]);
    const links = await env.DB.prepare("SELECT kind, value FROM links WHERE item_id = ? ORDER BY kind, value").bind(await idOf("comment:21")).all();
    expect(links.results).toEqual([
      { kind: "basecamp-recording", value: "20" },
      { kind: "basecamp-recording", value: "21" },
      { kind: "github-ref", value: "acme/site#12" },
      { kind: "github-ref", value: "acme/site#13" },
      { kind: "url", value: "3.basecamp.com/1/buckets/5/todos/20" },
      { kind: "url", value: "github.com/acme/site/pull/12" },
    ]);
    const people = await env.DB.prepare("SELECT role, source, person_id, name, user_id FROM people").all();
    expect(people.results).toHaveLength(2);
    expect(people.results.every((row) => row.user_id === "owner")).toBe(true);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM links WHERE user_id = 'owner' AND item_id = ?").bind(await idOf("comment:21")).first<{ n: number }>())!.n).toBe(6);
    expect(await itemLedger(env.DB, U, await idOf("comment:21"))).toMatchObject([{ event: "received" }]);
  });

  it("stores whether an item's text is an excerpt", async () => {
    await insertItems(env.DB, U, ACCT, "basecamp", [item("reading:23", { textIsExcerpt: true })]);
    expect(await env.DB.prepare("SELECT text_is_excerpt FROM items WHERE external_key = 'reading:23'").first()).toEqual({ text_is_excerpt: 1 });
  });

  it("reopens an item returned by sync after imported history was cleared", async () => {
    await insertItems(env.DB, U, ACCT, "basecamp", [item("comment:21")]);
    expect(await clearImportedHistoryItems(env.DB, U, ACCT)).toBe(1);
    expect(await ids("open")).toEqual([]);
    const result = await insertItems(env.DB, U, ACCT, "basecamp", [item("comment:21")]);
    expect(result).toEqual({ added: 0, skipped: 0, upgraded: 0, reopened: 1 });
    expect(await ids("open")).toEqual(["comment:21"]);
    expect((await itemLedger(env.DB, U, await idOf("comment:21"))).map((line) => [line.event, line.via, line.reason])).toEqual([
      ["received", null, null],
      ["dismissed", "clear-history", IMPORTED_HISTORY_REASON],
      ["reopened", "source", null],
    ]);
  });

  it.each([
    ["thread", 'muted thread "Re: Launch plan"'],
    ["sender", "muted Jane Doe"],
    ["container", "muted project Leto"],
  ] as const)("applies an active %s mute when a cleared item returns", async (scope, reason) => {
    await insertItems(env.DB, U, ACCT, "basecamp", [item("cleared"), item("keeper")]);
    await defer(env.DB, U, await idOf("keeper"), "2026-12-11T09:00:00.000Z", "2026-12-10T12:00:00.000Z");
    expect(await clearImportedHistoryItems(env.DB, U, ACCT)).toBe(1);
    await mute(env.DB, U, await idOf("keeper"), scope, "2026-12-10T12:01:00.000Z");

    const result = await insertItems(env.DB, U, ACCT, "basecamp", [item("cleared")], "2026-12-10T12:02:00.000Z");

    expect(result).toEqual({ added: 0, skipped: 1, upgraded: 0, reopened: 0 });
    expect(await env.DB.prepare("SELECT state, outcome FROM items WHERE external_key = 'cleared'").first()).toEqual({ state: "processed", outcome: "skipped" });
    expect((await itemLedger(env.DB, U, await idOf("cleared"))).map((line) => [line.event, line.via, line.reason, line.rule_id])).toEqual([
      ["received", null, null, null],
      ["dismissed", "clear-history", IMPORTED_HISTORY_REASON, null],
      ["skipped", null, reason, expect.any(Number)],
    ]);
  });

  it("does not reopen a manual Drop that uses the clear-history display reason", async () => {
    await insertItems(env.DB, U, ACCT, "basecamp", [item("comment:22")]);
    await drop(env.DB, U, await idOf("comment:22"), IMPORTED_HISTORY_REASON);
    const result = await insertItems(env.DB, U, ACCT, "basecamp", [item("comment:22", { kind: "mention", kindLabel: "mentioned you" })]);
    expect(result).toEqual({ added: 0, skipped: 0, upgraded: 1, reopened: 0 });
    expect(await ids("open")).toEqual([]);
    expect((await itemLedger(env.DB, U, await idOf("comment:22"))).map((line) => [line.event, line.via])).toEqual([
      ["received", null],
      ["dismissed", null],
      ["upgraded", null],
    ]);
  });

  it("upgrades a stored comment to a mention, once, with an `upgraded` ledger line", async () => {
    await insertItems(env.DB, U, ACCT, "basecamp", [item("comment:21")]);
    const r = await insertItems(env.DB, U, ACCT, "basecamp", [item("comment:21", { kind: "mention", kindLabel: "mentioned you" })]);
    expect(r.upgraded).toBe(1);
    const row = await env.DB.prepare("SELECT kind, kind_label, state FROM items").first();
    expect(row).toEqual({ kind: "mention", kind_label: "mentioned you", state: "open" });
    expect(await insertItems(env.DB, U, ACCT, "basecamp", [item("comment:21", { kind: "mention", kindLabel: "mentioned you" })])).toMatchObject({ upgraded: 0 });
    expect((await itemLedger(env.DB, U, await idOf("comment:21"))).map((line) => [line.event, line.rule_id])).toEqual([
      ["received", null],
      ["upgraded", null],
    ]);
  });

  it("names the mute rule on a skipped arrival's `received` line and on an upgrade the rule covers", async () => {
    await insertItems(env.DB, U, ACCT, "basecamp", [item("first")]);
    const { ruleId } = await mute(env.DB, U, await idOf("first"), "thread");
    await insertItems(env.DB, U, ACCT, "basecamp", [item("later")]);
    await insertItems(env.DB, U, ACCT, "basecamp", [item("later", { kind: "mention", kindLabel: "mentioned you" })]);
    expect((await itemLedger(env.DB, U, await idOf("later"))).map((line) => [line.event, line.rule_id])).toEqual([
      ["received", ruleId],
      ["skipped", ruleId],
      ["upgraded", ruleId],
    ]);
  });

  it("an `upgraded` line is not an outcome: a cleared item still returns, and undoing a mute still reopens what it skipped", async () => {
    await insertItems(env.DB, U, ACCT, "basecamp", [item("cleared")]);
    expect(await clearImportedHistoryItems(env.DB, U, ACCT)).toBe(1);
    // The mention upgrade lands while the item is still cleared; the next sync still brings it back.
    await insertItems(env.DB, U, ACCT, "basecamp", [item("other", { threadKey: "basecamp:1:5:99" })]);
    await env.DB.prepare("INSERT INTO ledger (user_id, item_id, event, at) VALUES (?, ?, 'upgraded', ?)").bind(U, await idOf("cleared"), nowIso()).run();
    expect(await insertItems(env.DB, U, ACCT, "basecamp", [item("cleared")])).toMatchObject({ reopened: 1 });

    const origin = await idOf("other");
    await mute(env.DB, U, origin, "thread");
    await insertItems(env.DB, U, ACCT, "basecamp", [item("skipped", { threadKey: "basecamp:1:5:99" })]);
    await insertItems(env.DB, U, ACCT, "basecamp", [item("skipped", { threadKey: "basecamp:1:5:99", kind: "mention", kindLabel: "mentioned you" })]);
    await undo(env.DB, U, origin);
    expect(await env.DB.prepare("SELECT state FROM items WHERE external_key = 'skipped'").first()).toEqual({ state: "open" });
  });
});

describe("migration 0006", () => {
  it("names the rule on `received` lines of arrivals a mute skipped before it, and on nothing else", async () => {
    await insertItems(env.DB, U, ACCT, "basecamp", [item("origin")]);
    const { ruleId } = await mute(env.DB, U, await idOf("origin"), "thread");
    await insertItems(env.DB, U, ACCT, "basecamp", [item("skipped-on-arrival"), item("elsewhere", { threadKey: "basecamp:1:5:99" })]);
    await insertItems(env.DB, U, ACCT, "basecamp", [item("open-then-muted", { threadKey: "basecamp:1:5:77" })]);
    await mute(env.DB, U, await idOf("open-then-muted"), "thread");
    // As written before 0006: no `received` line named a rule.
    await env.DB.prepare("UPDATE ledger SET rule_id = NULL WHERE event = 'received'").run();

    const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0006"))!;
    const backfill = migration.queries.find((q) => q.includes("UPDATE ledger"));
    expect(backfill).toBeTruthy();
    await env.DB.prepare(backfill!).run();

    const received = await env.DB.prepare("SELECT i.external_key, l.rule_id FROM ledger l JOIN items i ON i.id = l.item_id WHERE l.event = 'received' ORDER BY l.id").all();
    expect(received.results).toEqual([
      { external_key: "origin", rule_id: null },
      { external_key: "skipped-on-arrival", rule_id: ruleId },
      { external_key: "elsewhere", rule_id: null },
      { external_key: "open-then-muted", rule_id: null },
    ]);
  });
});

describe("verbs", () => {
  beforeEach(async () => {
    await insertItems(env.DB, U, ACCT, "basecamp", [item("a"), item("b", { createdAt: "2026-12-10T10:00:01.000Z" })]);
  });

  it("Done and Drop move an item to Processed with a ledger line; Undo reopens it with another", async () => {
    const a = await idOf("a");
    const b = await idOf("b");
    await markDone(env.DB, U, a);
    await drop(env.DB, U, b, "not mine");
    expect(await ids("open")).toEqual([]);
    expect(await ids("processed")).toHaveLength(2);
    await expect(markDone(env.DB, U, a)).rejects.toThrow(/already processed/);
    await undo(env.DB, U, a);
    expect(await ids("open")).toEqual(["a"]);
    expect((await itemLedger(env.DB, U, a)).map((l) => [l.event, l.via])).toEqual([
      ["received", null],
      ["done", "tray"],
      ["reopened", "undo"],
    ]);
    expect((await itemLedger(env.DB, U, b)).at(-1)).toMatchObject({ event: "dismissed", reason: "not mine" });
    expect(await counts(env.DB, U)).toEqual({ open: 1, deferred: 0, processed: 1 });
  });

  it("Defer hides an item until its date; the cron reopens it then", async () => {
    const a = await idOf("a");
    await defer(env.DB, U, a, "2026-12-11T09:00:00.000Z", "2026-12-10T12:00:00.000Z");
    expect((await listItems(env.DB, U, { view: "open", now: "2026-12-10T12:00:00.000Z" })).map((i) => i.external_key)).toEqual(["b"]);
    expect((await listItems(env.DB, U, { view: "deferred", now: "2026-12-10T12:00:00.000Z" })).map((i) => i.external_key)).toEqual(["a"]);
    // Once the date passes, the list shows it before the cron runs, and the cron records the reopening.
    expect((await listItems(env.DB, U, { view: "open", now: "2026-12-11T09:00:01.000Z" })).map((i) => i.external_key)).toEqual(["a", "b"]);
    expect(await reopenDueAllUsers(env.DB, "2026-12-11T09:00:01.000Z")).toBe(1);
    expect((await itemLedger(env.DB, U, a)).map((l) => l.event)).toEqual(["received", "deferred", "reopened"]);
    await expect(defer(env.DB, U, a, "yesterday-ish")).rejects.toThrow(/date/);
  });

  it("Mute makes a rule: the item and the open items it matches go to Processed, and later ones arrive skipped", async () => {
    await insertItems(env.DB, U, ACCT, "basecamp", [item("other-thread", { threadKey: "basecamp:1:5:99" })]);
    const a = await idOf("a");
    const res = await mute(env.DB, U, a, "thread");
    expect(res).toMatchObject({ label: 'thread "Re: Launch plan"', also: 1 });
    expect(await ids("open")).toEqual(["other-thread"]);
    const later = await insertItems(env.DB, U, ACCT, "basecamp", [item("c")]);
    expect(later).toEqual({ added: 0, skipped: 1, upgraded: 0, reopened: 0 });
    const c = await env.DB.prepare("SELECT state, outcome FROM items WHERE external_key = 'c'").first();
    expect(c).toEqual({ state: "processed", outcome: "skipped" });

    // Undo on the muted item ends the rule and reopens what it skipped.
    await undo(env.DB, U, a);
    expect(await ids("open")).toEqual(["a", "other-thread", "c", "b"]); // by the source's time, then arrival
    expect((await itemLedger(env.DB, U, a)).map((l) => l.event)).toEqual(["received", "muted", "unmuted", "reopened"]);
    expect((await itemLedger(env.DB, U, await idOf("c"))).map((l) => [l.event, l.via])).toEqual([
      ["received", null],
      ["skipped", null],
      ["reopened", "unmute"],
    ]);
    expect((await insertItems(env.DB, U, ACCT, "basecamp", [item("d")])).added).toBe(1);
  });

  it("Mute by sender and by project; nothing to mute is refused", async () => {
    await mute(env.DB, U, await idOf("a"), "sender");
    expect(await ids("open")).toEqual([]);
    await insertItems(env.DB, U, ACCT, "basecamp", [item("x", { authorId: null, containerId: null })]);
    await expect(mute(env.DB, U, await idOf("x"), "sender")).rejects.toThrow(/no sender/);
    await expect(mute(env.DB, U, await idOf("x"), "container")).rejects.toThrow(/no container/);
  });

  it("allows only one concurrent outcome for an item", async () => {
    const a = await idOf("a");
    const results = await Promise.allSettled([markDone(env.DB, U, a), drop(env.DB, U, a, "noise")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const events = (await itemLedger(env.DB, U, a)).map((line) => line.event);
    expect(events.filter((event) => event === "done" || event === "dismissed")).toHaveLength(1);
  });

  it("a concurrent mute changes matching items only when it wins", async () => {
    const a = await idOf("a");
    const b = await idOf("b");
    const [muted, done] = await Promise.allSettled([mute(env.DB, U, a, "thread"), markDone(env.DB, U, a)]);
    expect([muted, done].filter((result) => result.status === "fulfilled")).toHaveLength(1);
    if (muted.status === "fulfilled") {
      expect(done.status).toBe("rejected");
      expect(await env.DB.prepare("SELECT state, outcome FROM items WHERE id = ?").bind(a).first()).toEqual({ state: "processed", outcome: "muted" });
      expect(await ids("open")).toEqual([]);
      expect((await itemLedger(env.DB, U, b)).map((line) => line.event)).toEqual(["received", "skipped"]);
      expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM rules WHERE active = 1").first())!.n).toBe(1);
    } else {
      expect(done.status).toBe("fulfilled");
      expect(await env.DB.prepare("SELECT state, outcome FROM items WHERE id = ?").bind(a).first()).toEqual({ state: "processed", outcome: "done" });
      expect(await ids("open")).toEqual(["b"]);
      expect((await itemLedger(env.DB, U, b)).map((line) => line.event)).toEqual(["received"]);
      expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM rules WHERE active = 1").first())!.n).toBe(0);
    }
  });

  it("the source filter returns only that source", async () => {
    await upsertAccount(env.DB, U, { id: GH_ACCT, source: "github", identityId: "owner", identityName: "Owner", identityEmail: "owner@example.com", label: "calebl", hookPath: "gh" });
    await insertItems(env.DB, U, GH_ACCT, "github", [item("github:1", { accountLabel: "calebl" })]);
    expect((await listItems(env.DB, U, { view: "open", source: "basecamp" })).map((row) => row.external_key)).toEqual(["a", "b"]);
    expect((await listItems(env.DB, U, { view: "open", source: "github" })).map((row) => row.external_key)).toEqual(["github:1"]);
  });
});
