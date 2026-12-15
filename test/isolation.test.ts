/// <reference types="vite/client" />
/**
 * Two users on one deployment, each with their own separate tray: every read and write a request makes is the
 * viewer's own, and anything without a viewer (webhooks, the cron, the poller) acts only for the user its account
 * id names. User A is the owner; user B is a second `users` row inserted directly (nothing in the app adds users yet).
 */
import { createScheduledController, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollerStub, type AccountPoller } from "../src/account";
import { seal, unseal } from "../src/crypto";
import { insertItems, upsertAccount } from "../src/db";
import worker from "../src/index";
import type { NewItem } from "../src/items";
import { bootstrapOwner, newUserId } from "../src/users";
import { comment, FakeBasecamp, IDENTITY, JANE, note } from "./fake-basecamp";
import { resetDb } from "./reset";

const ORIGIN = "https://onetray.app";
const CLIENT_ID = "test-client-id";
const CLIENT_SECRET = "test-client-secret-0123456789";

interface Person {
  userId: string;
  email: string;
  identity: typeof IDENTITY;
  account: string;
}

const A: Person = { userId: "owner", email: "owner@example.com", identity: { ...IDENTITY }, account: `owner~basecamp-${IDENTITY.id}` };
const B_ID = newUserId();
const B_IDENTITY = { id: 8888888, first_name: "Bea", last_name: "Second", email_address: "b@example.com" };
const B: Person = { userId: B_ID, email: "b@example.com", identity: B_IDENTITY, account: `${B_ID}~basecamp-${B_IDENTITY.id}` };

/** Every table that holds a user's rows, children first (D1 enforces the foreign keys). */
const OWNED_TABLES = [
  "links", "mail_ids", "people", "ledger", "rules", "items", "identities", "groups", "oauth_states", "settings", "accounts",
  "api_token_hashes", "api_tokens", "device_codes", "consumers",
];

let bc: FakeBasecamp;
let keys: CryptoKeyPair;
let jwk: JsonWebKey & { kid: string };

function jwtBase64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function jwt(email: string): Promise<string> {
  const enc = (o: unknown) => jwtBase64url(new TextEncoder().encode(JSON.stringify(o)));
  const head = enc({ alg: "RS256", kid: jwk.kid, typ: "JWT" });
  const body = enc({ iss: "https://team.example.com", aud: ["test-aud"], email, exp: Math.floor(Date.now() / 1000) + 600 });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${jwtBase64url(new Uint8Array(sig))}`;
}

/** A request signed in through Access as `email`. */
async function call(email: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", await jwt(email));
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return SELF.fetch(`${ORIGIN}${path}`, { ...init, headers, redirect: "manual" });
}

const post = (who: Person, path: string, body: unknown = {}) => call(who.email, path, { method: "POST", body: JSON.stringify(body) });
const getJson = async <T>(who: Person, path: string): Promise<T> => (await call(who.email, path)).json() as Promise<T>;
const stub = (who: Person) => pollerStub(env, who.account);

/** The user's own Basecamp app, entered in the app (each user's settings are their own). */
async function setUp(who: Person): Promise<void> {
  const settings = await getJson<{ basecamp: { configured: boolean } }>(who, "/api/settings");
  if (!settings.basecamp.configured) expect((await post(who, "/api/settings/basecamp", { client_id: CLIENT_ID, client_secret: CLIENT_SECRET })).status).toBe(200);
}

async function startSignIn(who: Person): Promise<string> {
  const start = await call(who.email, "/oauth/basecamp/start");
  expect(start.status).toBe(302);
  return new URL(start.headers.get("location")!).searchParams.get("state")!;
}

/** Connect Basecamp as this user, signed in to Launchpad as their own identity. */
async function connect(who: Person): Promise<void> {
  await setUp(who);
  bc.identity = { ...who.identity };
  const back = await call(who.email, `/oauth/basecamp/callback?code=abc&state=${await startSignIn(who)}`);
  if (back.status !== 302) throw new Error(`sign-in answered ${back.status}: ${await back.text()}`);
  expect(back.headers.get("location")).toBe(`${ORIGIN}/accounts?connected=${who.account}`);
}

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
    text: "see https://github.com/acme/site/pull/12",
    textIsExcerpt: false,
    url: "https://3.basecamp.com/1/buckets/5/todos/20#__recording_21",
    containerId: "5",
    containerName: "Leto",
    threadKey: "basecamp:1:5:20",
    createdAt: "2026-12-10T10:00:00.000Z",
    ...o,
  };
}

/** An account row and items stored directly, as a poller would store them, without a Basecamp sign-in. */
async function seed(who: Person, items: NewItem[]): Promise<Record<string, number>> {
  await upsertAccount(env.DB, who.userId, {
    id: who.account,
    source: "basecamp",
    identityId: String(who.identity.id),
    identityName: who.identity.first_name,
    identityEmail: who.email,
    label: "Honcho Design",
    hookPath: `hook-${who.identity.id}-0123456789abcdef`,
  });
  await insertItems(env.DB, who.userId, who.account, "basecamp", items);
  const rows = await env.DB.prepare("SELECT id, external_key FROM items WHERE user_id = ?").bind(who.userId).all<{ id: number; external_key: string }>();
  return Object.fromEntries(rows.results.map((r) => [r.external_key, r.id]));
}

/** Everything a user owns in D1, to compare before and after another user's requests. */
async function owned(who: Person): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of OWNED_TABLES) {
    out[table] = (await env.DB.prepare(`SELECT * FROM ${table} WHERE user_id = ? ORDER BY rowid`).bind(who.userId).all()).results;
  }
  return out;
}

async function itemsOf(who: Person, view: string): Promise<string[]> {
  const page = await getJson<{ items: Array<{ external_key: string }> }>(who, `/api/items?view=${view}`);
  return page.items.map((i) => i.external_key);
}

/** Remove a user the way removal will: every row they own, then their `users` row. */
async function removeUser(who: Person): Promise<void> {
  await env.DB.batch([
    ...OWNED_TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(who.userId)),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(who.userId),
  ]);
}

beforeEach(async () => {
  await resetDb();
  await bootstrapOwner(env.DB, A.email);
  await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, '2026-12-10T00:00:00.000Z')").bind(B.userId, B.email).run();
  bc = new FakeBasecamp();
  keys = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  jwk = { ...((await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey), kid: crypto.randomUUID() };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host === "team.example.com") return Response.json({ keys: [jwk] });
    return bc.fetch(input, init);
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const who of [A, B]) await runInDurableObject(stub(who), (_o: AccountPoller, state) => state.storage.deleteAll());
});

describe("who gets in", () => {
  it("answers 403 to a verified Access identity with no users row, and lets each user in as themselves", async () => {
    const stranger = "stranger@example.com";
    for (const path of ["/api/items", "/api/accounts", "/api/settings", "/api/doctor"]) {
      expect((await call(stranger, path)).status).toBe(403);
    }
    expect((await call(stranger, "/api/items/1/done", { method: "POST", body: "{}" })).status).toBe(403);
    expect((await call(stranger, "/oauth/basecamp/start")).status).toBe(403);
    expect((await call(stranger, "/oauth/basecamp/callback?code=abc&state=x")).status).toBe(403);
    expect((await call(A.email, "/api/items")).status).toBe(200);
    expect((await call("B@Example.com", "/api/items")).status).toBe(200);
    expect((await env.DB.prepare("SELECT id, email FROM users ORDER BY email").all()).results).toEqual([
      { id: B.userId, email: B.email },
      { id: "owner", email: A.email },
    ]);
  });

  it("refuses a users row whose id could not scope an account id", async () => {
    await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES ('bad~id', 'tilde@example.com', '2026-12-10T00:00:00.000Z')").run();
    expect((await call("tilde@example.com", "/api/items")).status).toBe(403);
  });
});

describe("one user's requests never reach another user's rows", () => {
  it("answers 404 to every item and account verb on another user's ids, and changes nothing of theirs", async () => {
    const a = await seed(A, [item("comment:21"), item("comment:22"), item("comment:23")]);
    const b = await seed(B, [item("comment:21")]);
    expect((await post(A, `/api/items/${a["comment:22"]}/done`)).status).toBe(200);
    const before = await owned(A);

    expect((await call(B.email, `/api/items/${a["comment:21"]}`)).status).toBe(404);
    const until = new Date(Date.now() + 86_400_000).toISOString();
    for (const [verb, body] of [
      ["done", {}],
      ["defer", { until }],
      ["drop", { reason: "not mine" }],
      ["mute", { scope: "thread" }],
      ["mute", { scope: "sender" }],
      ["mute", { scope: "container" }],
    ] as const) {
      expect((await post(B, `/api/items/${a["comment:21"]}/${verb}`, body)).status, verb).toBe(404);
    }
    expect((await post(B, `/api/items/${a["comment:22"]}/undo`)).status).toBe(404);
    for (const verb of ["read", "disconnect", "webhooks", "clear-imported-history"]) {
      expect((await post(B, `/api/accounts/${A.account}/${verb}`)).status, verb).toBe(404);
    }

    expect(await owned(A)).toEqual(before);
    // B's own item answers B as usual.
    expect((await post(B, `/api/items/${b["comment:21"]}/done`)).status).toBe(200);
    expect(await owned(A)).toEqual(before);
  });

  it("lists, counts, accounts and the doctor show only the viewer's own rows", async () => {
    const a = await seed(A, [item("a-open"), item("a-deferred"), item("a-done")]);
    await seed(B, [item("b-open")]);
    expect((await post(A, `/api/items/${a["a-deferred"]}/defer`, { until: new Date(Date.now() + 86_400_000).toISOString() })).status).toBe(200);
    expect((await post(A, `/api/items/${a["a-done"]}/done`)).status).toBe(200);

    expect(await itemsOf(A, "open")).toEqual(["a-open"]);
    expect(await itemsOf(A, "deferred")).toEqual(["a-deferred"]);
    expect(await itemsOf(A, "processed")).toEqual(["a-done"]);
    expect(await itemsOf(B, "open")).toEqual(["b-open"]);
    expect(await itemsOf(B, "deferred")).toEqual([]);
    expect(await itemsOf(B, "processed")).toEqual([]);
    expect((await getJson<{ counts: unknown }>(A, "/api/items")).counts).toEqual({ open: 1, deferred: 1, processed: 1 });
    expect((await getJson<{ counts: unknown }>(B, "/api/items")).counts).toEqual({ open: 1, deferred: 0, processed: 0 });

    // B's Accounts page lists (and reconciles) only B's account: A's row is left exactly as it was.
    const accountA = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(A.account).first();
    const listed = await getJson<{ accounts: Array<{ id: string }> }>(B, "/api/accounts");
    expect(listed.accounts.map((x) => x.id)).toEqual([B.account]);
    expect(await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(A.account).first()).toEqual(accountA);
    expect((await getJson<{ accounts: Array<{ id: string }> }>(A, "/api/accounts")).accounts.map((x) => x.id)).toEqual([A.account]);

    const doctorB = await getJson<{ accounts: Array<{ id: string }>; counts: unknown }>(B, "/api/doctor");
    expect(doctorB.accounts.map((x) => x.id)).toEqual([B.account]);
    expect(doctorB.counts).toEqual({ open: 1, deferred: 0, processed: 0 });
    const doctorA = await getJson<{ accounts: Array<{ id: string }>; counts: unknown }>(A, "/api/doctor");
    expect(doctorA.accounts.map((x) => x.id)).toEqual([A.account]);
    expect(doctorA.counts).toEqual({ open: 1, deferred: 1, processed: 1 });
  });

  it.each(["thread", "sender", "container"] as const)("A's %s mute never skips or reopens B's items in the same Basecamp thread", async (scope) => {
    const a = await seed(A, [item("comment:21"), item("comment:22")]);
    const b = await seed(B, [item("comment:21"), item("comment:22")]);
    expect(Object.keys(b)).toEqual(Object.keys(a)); // the same Basecamp keys, thread, sender and project for both

    expect((await post(A, `/api/items/${a["comment:21"]}/mute`, { scope })).status).toBe(200);
    expect(await itemsOf(A, "open")).toEqual([]);
    expect(await itemsOf(B, "open")).toEqual(["comment:21", "comment:22"]);

    // A later notification on that thread arrives skipped for A only.
    await insertItems(env.DB, A.userId, A.account, "basecamp", [item("comment:23")]);
    await insertItems(env.DB, B.userId, B.account, "basecamp", [item("comment:23")]);
    expect(await itemsOf(A, "open")).toEqual([]);
    expect(await itemsOf(B, "open")).toEqual(["comment:21", "comment:22", "comment:23"]);
    const bBefore = await owned(B);
    expect(bBefore.rules).toEqual([]);

    // Undoing A's mute reopens A's items and touches nothing of B's.
    expect((await post(A, `/api/items/${a["comment:21"]}/undo`)).status).toBe(200);
    expect(await itemsOf(A, "open")).toEqual(["comment:21", "comment:22", "comment:23"]);
    expect(await owned(B)).toEqual(bBefore);
  });
});

describe("pollers act only for the user their account id names", () => {
  it("each poller stores only its own user's rows, and a removed user's poller halts on its next read", async () => {
    bc.unreads = [note(1, { type: "Assignment", thread: 10 }), note(2, { thread: 20, anchor: 21 })];
    bc.setComments(20, [comment(21, { parent: 20 })]);
    await connect(A);
    await connect(B);
    expect(await runDurableObjectAlarm(stub(A))).toBe(true);
    expect(await runDurableObjectAlarm(stub(B))).toBe(true);

    const items = await env.DB.prepare("SELECT user_id, account_id, external_key FROM items ORDER BY user_id, external_key").all<{ user_id: string; account_id: string; external_key: string }>();
    const keysOf = (who: Person) => items.results.filter((r) => r.user_id === who.userId).map((r) => r.external_key);
    expect(keysOf(A)).toHaveLength(2);
    expect(keysOf(B)).toEqual(keysOf(A));
    expect(items.results).toHaveLength(4);
    for (const row of items.results) expect(row.account_id.startsWith(`${row.user_id}~`)).toBe(true);
    for (const table of ["ledger", "links", "people"]) {
      const mismatched = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} t JOIN items i ON i.id = t.item_id WHERE t.user_id IS NULL OR t.user_id <> i.user_id`).first<{ n: number }>();
      expect(mismatched!.n, table).toBe(0);
      expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).bind(B.userId).first<{ n: number }>())!.n, table).toBeGreaterThan(0);
    }

    await runInDurableObject(stub(B), async (_o: AccountPoller, state) => {
      const stored = await state.storage.get<string>("grant");
      const grant = JSON.parse(await unseal(env.TOKEN_KEY, stored!)) as { expiresAt: number };
      grant.expiresAt = Date.now();
      await state.storage.put("grant", await seal(env.TOKEN_KEY, JSON.stringify(grant)));
    });
    await removeUser(B);
    bc.unreads = [...bc.unreads, note(3, { type: "Assignment", thread: 30, at: "2026-12-10T10:05:00.000Z" })];
    const tokenCalls = bc.tokenCalls.length;
    await runDurableObjectAlarm(stub(B));
    expect(bc.tokenCalls).toHaveLength(tokenCalls);
    expect((await stub(B).status()).halted).toMatch(/no longer exists/);
    expect(await runDurableObjectAlarm(stub(B))).toBe(false);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE user_id = ?").bind(B.userId).first<{ n: number }>())!.n).toBe(0);

    // A's poller keeps reading.
    expect(await runDurableObjectAlarm(stub(A))).toBe(true);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE user_id = ?").bind(A.userId).first<{ n: number }>())!.n).toBe(3);
  });

  it("a webhook wakes only the poller its account id names", async () => {
    await connect(A);
    await connect(B);
    for (const who of [A, B]) await runInDurableObject(stub(who), (_o: AccountPoller, state) => state.storage.setAlarm(Date.now() + 60_000));
    const hookB = (await env.DB.prepare("SELECT hook_path FROM accounts WHERE id = ?").bind(B.account).first<{ hook_path: string }>())!.hook_path;
    // B's hook path does not open A's account.
    expect((await SELF.fetch(`${ORIGIN}/hooks/basecamp/${A.account}/${hookB}`, { method: "POST" })).status).toBe(404);
    expect((await SELF.fetch(`${ORIGIN}/hooks/basecamp/${B.account}/${hookB}`, { method: "POST" })).status).toBe(204);
    const alarm = (who: Person) => runInDurableObject(stub(who), (_o: AccountPoller, state) => state.storage.getAlarm());
    expect((await alarm(B))! - Date.now()).toBeLessThan(10_000);
    expect((await alarm(A))! - Date.now()).toBeGreaterThan(30_000);
  });
});

describe("Basecamp sign-in is bound to the viewer", () => {
  it("a sign-in A started cannot be completed in B's session, and stays A's to complete", async () => {
    await setUp(A);
    await setUp(B);
    const state = await startSignIn(A);
    const stolen = await call(B.email, `/oauth/basecamp/callback?code=abc&state=${state}`);
    expect(stolen.status).toBe(400);
    expect(await stolen.text()).toContain("Sign-in expired");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first<{ n: number }>())!.n).toBe(0);
    expect((await call(A.email, `/oauth/basecamp/callback?code=abc&state=${state}`)).status).toBe(302);
    expect((await env.DB.prepare("SELECT id FROM accounts").all()).results).toEqual([{ id: A.account }]);
  });

  it("B signing in to Basecamp as A's identity is refused", async () => {
    await setUp(B);
    bc.identity = { ...A.identity };
    const back = await call(B.email, `/oauth/basecamp/callback?code=abc&state=${await startSignIn(B)}`);
    expect(back.status).toBe(403);
    expect(await back.text()).toContain(`Sign in to Basecamp as ${B.email}`);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first<{ n: number }>())!.n).toBe(0);
  });

  it("an email on the user's own agent-seat list cannot connect", async () => {
    await setUp(B);
    // Saving your own email as an agent seat is refused, so write the row directly.
    await env.DB.prepare("INSERT INTO settings (user_id, key, value, sealed, updated_at) VALUES (?, 'agent_emails', ?, 0, '2026-12-10T00:00:00.000Z')").bind(B.userId, B.email).run();
    bc.identity = { ...B.identity };
    const back = await call(B.email, `/oauth/basecamp/callback?code=abc&state=${await startSignIn(B)}`);
    expect(back.status).toBe(403);
    expect(await back.text()).toContain("agent's seat");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first<{ n: number }>())!.n).toBe(0);
  });
});

describe("the cron sweeps every user", () => {
  it("reopens both users' due deferred items and re-arms both users' lost alarms", async () => {
    bc.unreads = [note(1, { type: "Assignment", thread: 10 })];
    await connect(A);
    await connect(B);
    await runDurableObjectAlarm(stub(A));
    await runDurableObjectAlarm(stub(B));
    for (const who of [A, B]) await runInDurableObject(stub(who), (_o: AccountPoller, state) => state.storage.deleteAlarm());
    await env.DB.prepare("UPDATE items SET state = 'deferred', defer_until = '2000-01-01T00:00:00.000Z'").run();

    await worker.scheduled(createScheduledController(), env);

    expect(await runDurableObjectAlarm(stub(A))).toBe(true);
    expect(await runDurableObjectAlarm(stub(B))).toBe(true);
    const rows = await env.DB.prepare("SELECT user_id, state FROM items ORDER BY user_id").all();
    expect(rows.results).toEqual(
      [A, B].map((who) => ({ user_id: who.userId, state: "open" })).sort((x, y) => x.user_id.localeCompare(y.user_id)),
    );
    const reopened = await env.DB.prepare("SELECT l.user_id, i.user_id AS item_user FROM ledger l JOIN items i ON i.id = l.item_id WHERE l.event = 'reopened' AND l.via = 'defer'").all<{ user_id: string; item_user: string }>();
    expect(reopened.results).toHaveLength(2);
    for (const line of reopened.results) expect(line.user_id).toBe(line.item_user);
  });
});

describe("settings are each user's own", () => {
  it("B cannot read or replace A's Basecamp app", async () => {
    await setUp(A);
    const aSettings = (await env.DB.prepare("SELECT * FROM settings WHERE user_id = ? ORDER BY key").bind(A.userId).all()).results;

    const seen = await call(B.email, "/api/settings");
    const text = await seen.text();
    expect(JSON.parse(text)).toMatchObject({ basecamp: { configured: false, client_id: null }, agent_emails: [] });
    expect(text).not.toContain(CLIENT_ID);
    expect((await getJson<{ config: { basecamp_app: boolean } }>(B, "/api/doctor")).config.basecamp_app).toBe(false);

    // Saving an app as B writes B's own row only.
    expect((await post(B, "/api/settings/basecamp", { client_id: "b-client-id-0001", client_secret: "b-client-secret-0123456789" })).status).toBe(200);
    expect((await env.DB.prepare("SELECT * FROM settings WHERE user_id = ? ORDER BY key").bind(A.userId).all()).results).toEqual(aSettings);
    expect((await getJson<{ basecamp: { client_id: string } }>(A, "/api/settings")).basecamp.client_id).toBe(CLIENT_ID);
    expect((await getJson<{ basecamp: { client_id: string } }>(B, "/api/settings")).basecamp.client_id).toBe("b-client-id-0001");
  });

  it("B's agent seats label only B's items", async () => {
    bc.unreads = [note(1, { type: "Assignment", thread: 10, who: JANE })];
    await connect(A);
    await connect(B);
    expect((await post(B, "/api/settings/agents", { emails: JANE.email_address })).status).toBe(200);
    expect((await getJson<{ agent_emails: string[] }>(A, "/api/settings")).agent_emails).toEqual([]);
    await runDurableObjectAlarm(stub(A));
    await runDurableObjectAlarm(stub(B));
    const roles = await env.DB.prepare("SELECT user_id, author_role FROM items").all<{ user_id: string; author_role: string }>();
    expect(roles.results.find((r) => r.user_id === A.userId)!.author_role).not.toBe("agent");
    expect(roles.results.find((r) => r.user_id === B.userId)!.author_role).toBe("agent");
  });
});

describe("structure", () => {
  const sources = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });

  it("names the owner's id only in the bootstrap module", () => {
    expect(Object.keys(sources)).toContain("../src/db.ts");
    const naming = Object.entries(sources)
      .filter(([, text]) => /\bOWNER_ID\b|["'`]owner["'`]/.test(text))
      .map(([path]) => path);
    expect(naming).toEqual(["../src/users.ts"]);
  });
});
