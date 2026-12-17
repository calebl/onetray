/**
 * The Worker end to end, inside workerd: the Access gate, Basecamp sign-in, the poller's reads (save then
 * advance, the identity check, refresh), webhook wake-ups and the cron sweep. Basecamp and Access's signing keys
 * are fakes; nothing reaches the network.
 */
import { createScheduledController, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollerStub, type AccountPoller } from "../src/account";
import { IMPORTED_HISTORY_REASON, insertItems } from "../src/db";
import worker from "../src/index";
import type { NewItem } from "../src/items";
import { ACCOUNT, comment, FakeBasecamp, IDENTITY, line, note, OWNER, PROJECT } from "./fake-basecamp";
import { resetDb } from "./reset";

const ORIGIN = "https://onetray.app";
const ACCOUNT_ID = "owner~basecamp-9999999";

type WebhookProgress = {
  added: number;
  present: number;
  refused: number;
  newlyRefused: number;
  left: number;
};

let bc: FakeBasecamp;
let keys: CryptoKeyPair;
let jwk: JsonWebKey & { kid: string };

function jwtBase64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64(value: string): Uint8Array {
  const standard = value.replace(/-/g, "+").replace(/_/g, "/");
  const decoded = atob(standard + "=".repeat((4 - (standard.length % 4)) % 4));
  return Uint8Array.from(decoded, (char) => char.charCodeAt(0));
}

async function decryptStored(value: string, rawKey = decodeBase64(env.TOKEN_KEY!)): Promise<string> {
  const [version, iv, ciphertext, extra] = value.split(".");
  if (version !== "v1" || !iv || !ciphertext || extra) throw new Error("invalid sealed value");
  const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decodeBase64(iv) }, key, decodeBase64(ciphertext));
  return new TextDecoder().decode(plain);
}

function tamper(value: string): string {
  const parts = value.split(".");
  parts[2] = `${parts[2]![0] === "A" ? "B" : "A"}${parts[2]!.slice(1)}`;
  return parts.join(".");
}

async function jwt(claims: Record<string, unknown>): Promise<string> {
  const enc = (o: unknown) => jwtBase64url(new TextEncoder().encode(JSON.stringify(o)));
  const head = enc({ alg: "RS256", kid: jwk.kid, typ: "JWT" });
  const body = enc({ iss: "https://team.example.com", aud: ["test-aud"], email: "owner@example.com", exp: Math.floor(Date.now() / 1000) + 600, ...claims });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${jwtBase64url(new Uint8Array(sig))}`;
}

async function call(path: string, init: RequestInit & { claims?: Record<string, unknown>; anonymous?: boolean } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!init.anonymous) headers.set("cf-access-jwt-assertion", await jwt(init.claims ?? {}));
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return SELF.fetch(`${ORIGIN}${path}`, { ...init, headers, redirect: "manual" });
}

const CLIENT_ID = "test-client-id";
const CLIENT_SECRET = "test-client-secret-0123456789";

/** The owner's one-time setup, done in the app: the Basecamp app's credentials and the agent seats. */
async function setUp(): Promise<void> {
  const settings = (await (await call("/api/settings")).json()) as { basecamp: { configured: boolean } };
  if (!settings.basecamp.configured) {
    const app = await call("/api/settings/basecamp", { method: "POST", body: JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET }) });
    expect(app.status).toBe(200);
  }
  const agents = await call("/api/settings/agents", { method: "POST", body: JSON.stringify({ emails: "Agent@Example.com" }) });
  expect(agents.status).toBe(200);
}

function seats(count: number): void {
  bc.accounts = Array.from({ length: count }, (_, i) => {
    const id = 10_000 + i;
    bc.profiles.set(id, { ...OWNER });
    return { product: "bc3", id, name: `Seat ${i + 1}`, href: `https://3.basecampapi.com/${id}`, app_href: `https://3.basecamp.com/${id}` };
  });
}

async function signIn(): Promise<void> {
  await setUp();
  const start = await call("/oauth/basecamp/start");
  expect(start.status).toBe(302);
  const to = new URL(start.headers.get("location")!);
  expect(to.origin + to.pathname).toBe("https://launchpad.37signals.com/authorization/new");
  expect(to.searchParams.get("redirect_uri")).toBe("https://onetray.app/oauth/basecamp/callback");
  const back = await call(`/oauth/basecamp/callback?code=abc&state=${to.searchParams.get("state")}`);
  if (back.status !== 302) throw new Error(`sign-in answered ${back.status}: ${await back.text()}`);
  expect(back.headers.get("location")).toBe(`https://onetray.app/accounts?connected=${ACCOUNT_ID}`);
}

const stub = () => pollerStub(env, ACCOUNT_ID);

beforeEach(async () => {
  await resetDb();
  bc = new FakeBasecamp();
  keys = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  // A new key, under a new kid, for every test (the Worker caches the team's keys by kid, as Access rotates them).
  jwk = { ...((await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey), kid: crypto.randomUUID() };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host === "team.example.com") return Response.json({ keys: [jwk] });
    return bc.fetch(input, init);
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.deleteAll());
});

describe("the Access gate", () => {
  it("answers only a valid Access identity for the owner", async () => {
    expect((await call("/api/items", { anonymous: true })).status).toBe(403);
    expect((await call("/api/items", { claims: { email: "someone@else.example" } })).status).toBe(403);
    expect((await call("/api/items", { claims: { aud: ["other-app"] } })).status).toBe(403);
    expect((await call("/api/items", { claims: { iss: "https://evil.example.com" } })).status).toBe(403);
    expect((await call("/api/items", { claims: { exp: Math.floor(Date.now() / 1000) - 5 } })).status).toBe(403);
    expect((await call("/oauth/basecamp/start", { anonymous: true })).status).toBe(403);
    expect((await call("/api/items", { claims: { email: "Owner@Example.com" } })).status).toBe(200);
  });

  it("refuses a token signed by another key", async () => {
    const good = await jwt({});
    const other = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const [h, b] = good.split(".");
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", other.privateKey, new TextEncoder().encode(`${h}.${b}`));
    const forged = `${h}.${b}.${jwtBase64url(new Uint8Array(sig))}`;
    const res = await SELF.fetch(`${ORIGIN}/api/items`, { headers: { "cf-access-jwt-assertion": forged } });
    expect(res.status).toBe(403);
  });

  it("refuses cross-site writes", async () => {
    expect((await call("/api/items/1/done", { method: "POST", body: "{}", headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await call("/api/items/1/done", { method: "POST", body: "x=1", headers: { "content-type": "application/x-www-form-urlencoded" } })).status).toBe(415);
  });
});

describe("route shapes", () => {
  it("does not execute routes with trailing segments", async () => {
    bc.unreads = [note(70, { type: "Assignment", thread: 700 })];
    await signIn();
    await runDurableObjectAlarm(stub());
    const item = await env.DB.prepare("SELECT id FROM items").first<{ id: number }>();

    expect((await call("/oauth/basecamp/start/extra")).status).toBe(404);
    expect((await call(`/api/items/${item!.id}/done/extra`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await call(`/api/accounts/${ACCOUNT_ID}/read/extra`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await call("/api/settings/agents/extra", { method: "POST", body: JSON.stringify({ emails: "other@example.com" }) })).status).toBe(404);
    expect((await call("/api/doctor/extra")).status).toBe(404);

    expect((await env.DB.prepare("SELECT state FROM items WHERE id = ?").bind(item!.id).first())!.state).toBe("open");
    expect(((await (await call("/api/settings")).json()) as { agent_emails: string[] }).agent_emails).toEqual(["agent@example.com"]);
  });
});

describe("Basecamp sign-in and the poller", () => {
  it("signs in, reads the owner's notifications into the tray, and keeps no token in D1", async () => {
    bc.unreads = [note(2, { thread: 20, anchor: 21 }), note(3, { type: "Assignment", thread: 30, title: "Ship the deck" })];
    bc.setComments(20, [comment(21, { parent: 20, content: "<p>Can you review?</p>" })]);
    await signIn();
    expect(bc.tokenCalls[0]!.get("grant_type")).toBe("authorization_code");
    expect(bc.tokenCalls[0]!.get("client_id")).toBe(CLIENT_ID);
    expect(bc.tokenCalls[0]!.get("client_secret")).toBe(CLIENT_SECRET);
    expect(await runDurableObjectAlarm(stub())).toBe(true);

    const res = await call("/api/items?view=open");
    const data = (await res.json()) as { items: Array<Record<string, unknown>>; counts: Record<string, number> };
    expect(data.items.map((i) => [i.kind, i.title, i.author_name, i.account_label, i.text_is_excerpt])).toEqual([
      ["comment", "Launch plan", "Jane Doe", "Honcho Design", 0],
      ["assignment", "Ship the deck", "Jane Doe", "Honcho Design", 1],
    ]);
    expect(data.counts).toEqual({ open: 2, deferred: 0, processed: 0 });

    const dump = await env.DB.prepare("SELECT * FROM accounts").all();
    expect(JSON.stringify(dump.results)).not.toContain("access-1");
    expect(dump.results[0]).toMatchObject({ id: ACCOUNT_ID, status: "ok", label: "Honcho Design" });
    const stored = await runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.get<string>("grant"));
    expect(stored).toMatch(/^v1\./);
    expect(stored).not.toContain("access-1");
    expect(JSON.parse(await decryptStored(stored!))).toMatchObject({ access: "access-1", refresh: "refresh-1" });
    await expect(decryptStored(stored!, new Uint8Array(32).fill(7))).rejects.toThrow();

    // A second read with nothing new adds nothing; the alarm keeps itself armed.
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect(((await (await call("/api/items")).json()) as { items: unknown[] }).items).toHaveLength(2);
    const status = (await (await call("/api/accounts")).json()) as { accounts: Array<Record<string, any>> };
    expect(status.accounts[0]).not.toHaveProperty("hook_path");
    expect(status.accounts[0]!.poller).toMatchObject({ connected: true, seats: ["Honcho Design"], halted: null });
    expect(status.accounts[0]!.poller.nextReadAt).not.toBeNull();
  });

  it("refuses a Basecamp identity whose email is not the Access owner's", async () => {
    bc.identity = { ...IDENTITY, email_address: "someone@example.com" };
    await setUp();
    const start = await call("/oauth/basecamp/start");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const back = await call(`/oauth/basecamp/callback?code=abc&state=${state}`);
    expect(back.status).toBe(403);
    expect(await back.text()).toContain("owner@example.com");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first())!.n).toBe(0);
  });

  it("refuses to connect an agent's seat (it is not the owner's identity)", async () => {
    bc.identity = { ...IDENTITY, email_address: "agent@example.com" };
    await setUp();
    const start = await call("/oauth/basecamp/start");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const back = await call(`/oauth/basecamp/callback?code=abc&state=${state}`);
    expect(back.status).toBe(403);
    // The owner-email check refuses first; an agent seat can never be the owner (saving the owner as an agent is refused).
    expect(await back.text()).toContain("Sign in to Basecamp as owner@example.com");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first())!.n).toBe(0);
  });

  it("cleans up a failed first connection without storing an account", async () => {
    await setUp();
    const start = await call("/oauth/basecamp/start");
    const oauthState = new URL(start.headers.get("location")!).searchParams.get("state");
    const failedStub = {
      stageSignIn: vi.fn(async () => { throw new Error("storage unavailable"); }),
      commitSignIn: vi.fn(async () => {}),
      cancelSignIn: vi.fn(async () => false),
      disconnect: vi.fn(async () => {}),
    };
    const failingEnv = new Proxy(env, {
      get(target, property) {
        if (property === "ACCOUNT") return { idFromName: () => ({}), get: () => failedStub };
        return Reflect.get(target, property);
      },
    });
    const request = new Request(`${ORIGIN}/oauth/basecamp/callback?code=first&state=${oauthState}`, {
      headers: { "cf-access-jwt-assertion": await jwt({}) },
    });
    const back = await worker.fetch(request, failingEnv);
    expect(back.status).toBe(502);
    expect(failedStub.disconnect).not.toHaveBeenCalled();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first())!.n).toBe(0);
  });

  it("refuses a stale or reused sign-in state", async () => {
    await setUp();
    const start = await call("/oauth/basecamp/start");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    expect((await call(`/oauth/basecamp/callback?code=abc&state=${state}`)).status).toBe(302);
    expect((await call(`/oauth/basecamp/callback?code=abc&state=${state}`)).status).toBe(400);
    expect((await call(`/oauth/basecamp/callback?code=abc&state=forged`)).status).toBe(400);
  });

  it("consumes a valid state when Basecamp denies the sign-in", async () => {
    await setUp();
    const start = await call("/oauth/basecamp/start");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const denied = await call(`/oauth/basecamp/callback?error=access_denied&state=${state}`);
    expect(denied.status).toBe(400);
    expect(await denied.text()).toContain("access_denied");
    expect((await call(`/oauth/basecamp/callback?code=abc&state=${state}`)).status).toBe(400);
    const forged = await call("/oauth/basecamp/callback?error=access_denied&state=forged");
    expect(await forged.text()).toContain("Sign-in expired");
  });

  it("a failed attempt-owned commit restores the existing D1 account", async () => {
    await signIn();
    const beforeAccount = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(ACCOUNT_ID).first();
    const start = await call("/oauth/basecamp/start");
    const oauthState = new URL(start.headers.get("location")!).searchParams.get("state");
    bc.accounts = [{ ...bc.accounts[0]!, name: "Replacement account" }];
    const failedStub = {
      stageSignIn: vi.fn(async (_input: unknown, _attempt: string) => {}),
      commitSignIn: vi.fn(async (_attempt: string, account: { label: string }) => {
        await env.DB.prepare("UPDATE accounts SET label = ?, status = 'ok' WHERE id = ?").bind(account.label, ACCOUNT_ID).run();
        throw new Error("storage unavailable");
      }),
      cancelSignIn: vi.fn(async (_attempt: string) => true),
    };
    const failingEnv = new Proxy(env, {
      get(target, property) {
        if (property === "ACCOUNT") return { idFromName: () => ({}), get: () => failedStub };
        return Reflect.get(target, property);
      },
    });
    const request = new Request(`${ORIGIN}/oauth/basecamp/callback?code=replacement&state=${oauthState}`, {
      headers: { "cf-access-jwt-assertion": await jwt({}) },
    });
    const back = await worker.fetch(request, failingEnv);
    expect(back.status).toBe(502);
    const attempt = failedStub.stageSignIn.mock.calls[0]![1];
    expect(failedStub.commitSignIn).toHaveBeenCalledWith(attempt, expect.objectContaining({ label: "Replacement account" }));
    expect(failedStub.cancelSignIn).toHaveBeenCalledWith(attempt);
    expect(await env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(ACCOUNT_ID).first()).toEqual(beforeAccount);
  });

  it("a disconnect after staging is not overwritten by the callback's D1 write", async () => {
    await signIn();
    const start = await call("/oauth/basecamp/start");
    const oauthState = new URL(start.headers.get("location")!).searchParams.get("state");
    bc.accounts = [{ ...bc.accounts[0]!, name: "Disconnected replacement" }];
    const disconnectedStub = {
      stageSignIn: vi.fn(async () => { await env.DB.prepare("UPDATE accounts SET status = 'disconnected' WHERE id = ?").bind(ACCOUNT_ID).run(); }),
      commitSignIn: vi.fn(async () => { throw new Error("this sign-in attempt was superseded"); }),
      cancelSignIn: vi.fn(async () => false),
    };
    const disconnectedEnv = new Proxy(env, {
      get(target, property) {
        if (property === "ACCOUNT") return { idFromName: () => ({}), get: () => disconnectedStub };
        return Reflect.get(target, property);
      },
    });
    const request = new Request(`${ORIGIN}/oauth/basecamp/callback?code=replacement&state=${oauthState}`, {
      headers: { "cf-access-jwt-assertion": await jwt({}) },
    });

    expect((await worker.fetch(request, disconnectedEnv)).status).toBe(502);
    expect(await env.DB.prepare("SELECT status FROM accounts WHERE id = ?").bind(ACCOUNT_ID).first()).toEqual({ status: "disconnected" });
  });

  it("a superseded callback cannot replace the winning D1 metadata", async () => {
    await signIn();
    await env.DB.prepare("UPDATE accounts SET label = 'Winning callback' WHERE id = ?").bind(ACCOUNT_ID).run();
    const start = await call("/oauth/basecamp/start");
    const oauthState = new URL(start.headers.get("location")!).searchParams.get("state");
    bc.accounts = [{ ...bc.accounts[0]!, name: "Losing callback label" }];
    const supersededStub = {
      stageSignIn: vi.fn(async () => {}),
      commitSignIn: vi.fn(async () => { throw new Error("this sign-in attempt was superseded"); }),
      cancelSignIn: vi.fn(async () => false),
    };
    const supersededEnv = new Proxy(env, {
      get(target, property) {
        if (property === "ACCOUNT") return { idFromName: () => ({}), get: () => supersededStub };
        return Reflect.get(target, property);
      },
    });
    const request = new Request(`${ORIGIN}/oauth/basecamp/callback?code=newer&state=${oauthState}`, {
      headers: { "cf-access-jwt-assertion": await jwt({}) },
    });

    expect((await worker.fetch(request, supersededEnv)).status).toBe(502);
    expect(await env.DB.prepare("SELECT status, label FROM accounts WHERE id = ?").bind(ACCOUNT_ID).first()).toEqual({ status: "ok", label: "Winning callback" });
  });

  it("stops reading when the Launchpad identity email changes", async () => {
    await signIn();
    await runDurableObjectAlarm(stub());
    bc.identity = { ...IDENTITY, email_address: "someone@example.com" };
    await runInDurableObject(stub(), async (_o: AccountPoller, state) => {
      const meta = await state.storage.get<any>("meta");
      meta.checkedAt = 0;
      await state.storage.put("meta", meta);
    });
    await runDurableObjectAlarm(stub());
    expect((await env.DB.prepare("SELECT status FROM accounts").first())!.status).toBe("reauth");
  });

  it("checks every seat identity before reading any seat", async () => {
    seats(2);
    await signIn();
    const first = bc.accounts[0]!;
    const second = bc.accounts[1]!;
    bc.seatReadings.set(first.id, { unreads: [note(8, { type: "Assignment", thread: 80 })], reads: [] });
    bc.profiles.set(second.id, { ...OWNER, id: 7777, name: "Someone Else" });
    bc.calls = [];

    await runDurableObjectAlarm(stub());

    expect(bc.calls.filter((entry) => entry.includes("/my/profile.json"))).toHaveLength(2);
    expect(bc.calls.some((entry) => entry.includes("/my/readings.json"))).toBe(false);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first())!.n).toBe(0);
    expect((await env.DB.prepare("SELECT status FROM accounts").first())!.status).toBe("reauth");
    await runInDurableObject(stub(), async (_o: AccountPoller, state) => {
      expect(await state.storage.get(`seat:${first.id}`)).toBeUndefined();
    });
  });

  it("stops reading, and asks for sign-in again, when a Basecamp seat changes person", async () => {
    await signIn();
    await runDurableObjectAlarm(stub());
    bc.profile = { ...OWNER, id: 7777, name: "Someone Else" };
    bc.unreads = [note(9, { type: "Assignment", thread: 90 })];
    await runDurableObjectAlarm(stub());
    const acct = await env.DB.prepare("SELECT status, status_detail FROM accounts").first<{ status: string; status_detail: string }>();
    expect(acct!.status).toBe("reauth");
    expect(acct!.status_detail).toContain("sign in again");
    expect(await runDurableObjectAlarm(stub())).toBe(false); // no alarm: it does nothing
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first())!.n).toBe(0);
    // The cron does not re-arm a halted account.
    await worker.scheduled(createScheduledController(), env);
    expect(await runDurableObjectAlarm(stub())).toBe(false);
    // Signing in again as the owner resumes.
    bc.profile = { ...OWNER };
    await signIn();
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect((await env.DB.prepare("SELECT status FROM accounts").first())!.status).toBe("ok");
  });

  it("refreshes a refused token once, then uses the refreshed token", async () => {
    await signIn();
    await runDurableObjectAlarm(stub());
    const realFetch = bc.fetch;
    const authorizations: string[] = [];
    bc.fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const authorization = req.headers.get("authorization") ?? "";
      if (authorization) authorizations.push(authorization);
      if (authorization === "Bearer access-1") return new Response("expired", { status: 401 });
      return realFetch(input, init);
    };
    await runDurableObjectAlarm(stub());
    expect(bc.tokenCalls.at(-1)!.get("grant_type")).toBe("refresh_token");
    expect(bc.tokenCalls.at(-1)!.get("refresh_token")).toBe("refresh-1");
    bc.unreads = [note(4, { type: "Assignment", thread: 40 })];
    await runDurableObjectAlarm(stub());
    expect(authorizations).toContain("Bearer access-2");
    expect((await env.DB.prepare("SELECT status FROM accounts").first())!.status).toBe("ok");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first())!.n).toBe(1);
  });

  it("retries a transient reactive refresh failure without halting", async () => {
    await signIn();
    await runDurableObjectAlarm(stub());
    const realFetch = bc.fetch;
    bc.fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.headers.get("authorization") === "Bearer access-1") return new Response("expired", { status: 401 });
      return realFetch(input, init);
    };
    bc.tokenError = { status: 503, body: "unavailable" };
    await runDurableObjectAlarm(stub());
    expect((await env.DB.prepare("SELECT status, status_detail FROM accounts").first())!).toMatchObject({ status: "error" });
    expect((await env.DB.prepare("SELECT status_detail FROM accounts").first())!.status_detail).toContain("token refresh failed");
    expect((await stub().status()).nextReadAt).not.toBeNull();
    bc.tokenError = null;
    await runDurableObjectAlarm(stub());
    await runDurableObjectAlarm(stub());
    expect((await env.DB.prepare("SELECT status FROM accounts").first())!.status).toBe("ok");
  });

  it("honors Retry-After when token refresh is rate limited", async () => {
    await signIn();
    await runDurableObjectAlarm(stub());
    const realFetch = bc.fetch;
    bc.fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.headers.get("authorization") === "Bearer access-1") return new Response("expired", { status: 401 });
      return realFetch(input, init);
    };
    const before = Date.now();
    bc.tokenError = { status: 429, body: "slow down", retryAfter: new Date(before + 120_000).toUTCString() };

    await runDurableObjectAlarm(stub());

    const status = await stub().status();
    expect((await env.DB.prepare("SELECT status_detail FROM accounts").first())!.status_detail).toContain("429");
    expect(Date.parse(status.nextReadAt!)).toBeGreaterThanOrEqual(before + 119_000);
    expect(Date.parse(status.nextReadAt!)).toBeLessThanOrEqual(before + 125_000);
  });

  it("halts only when Basecamp rejects the refresh grant", async () => {
    await signIn();
    await runDurableObjectAlarm(stub());
    const realFetch = bc.fetch;
    bc.fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.headers.get("authorization") === "Bearer access-1") return new Response("expired", { status: 401 });
      return realFetch(input, init);
    };
    bc.tokenError = { status: 400, body: JSON.stringify({ error: "invalid_grant" }) };
    await runDurableObjectAlarm(stub());
    expect((await env.DB.prepare("SELECT status, status_detail FROM accounts").first())!).toMatchObject({ status: "reauth" });
    expect((await env.DB.prepare("SELECT status_detail FROM accounts").first())!.status_detail).toContain("refresh grant");
    expect(await runDurableObjectAlarm(stub())).toBe(false);
  });

  it("accepts the seat limit, refuses one over, and polls every supported seat", async () => {
    await setUp();
    seats(11);
    let start = await call("/oauth/basecamp/start");
    let state = new URL(start.headers.get("location")!).searchParams.get("state");
    let back = await call(`/oauth/basecamp/callback?code=too-many&state=${state}`);
    expect(back.status).toBe(400);
    expect(await back.text()).toContain("up to 10");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first())!.n).toBe(0);

    seats(10);
    start = await call("/oauth/basecamp/start");
    state = new URL(start.headers.get("location")!).searchParams.get("state");
    back = await call(`/oauth/basecamp/callback?code=at-limit&state=${state}`);
    expect(back.status).toBe(302);
    expect((await stub().status()).seats).toHaveLength(10);
    await runInDurableObject(stub(), async (_o: AccountPoller, storage) => {
      const meta = await storage.storage.get<any>("meta");
      meta.checkedAt = 0;
      await storage.storage.put("meta", meta);
    });
    bc.calls = [];
    await runDurableObjectAlarm(stub());
    expect(bc.calls.filter((entry) => entry.includes("/my/readings.json"))).toHaveLength(10);
    expect(bc.calls.some((entry) => entry.includes("launchpad.37signals.com/authorization.json"))).toBe(true);
    expect((await env.DB.prepare("SELECT status FROM accounts").first())!.status).toBe("ok");
  });

  it("a failed read keeps established seat and thread cursors", async () => {
    seats(2);
    const [first, second] = bc.accounts;
    bc.seatReadings.set(first!.id, { unreads: [note(4, { thread: 40, anchor: 41 })], reads: [] });
    bc.seatReadings.set(second!.id, { unreads: [note(104, { type: "Assignment", thread: 140 })], reads: [] });
    bc.setComments(40, [comment(41, { parent: 40 })]);
    await signIn();
    await runDurableObjectAlarm(stub());
    const before = await runInDurableObject(stub(), async (_o: AccountPoller, state) => [
      await state.storage.get(`seat:${first!.id}`),
      await state.storage.get(`seat:${second!.id}`),
    ]);

    bc.seatReadings.set(first!.id, { unreads: [note(4, { thread: 40, anchor: 42, at: "2026-12-10T10:01:00.000Z" })], reads: [] });
    bc.seatReadings.set(second!.id, { unreads: [note(105, { type: "Assignment", thread: 150, at: "2026-12-10T10:01:01.000Z" })], reads: [] });
    bc.setComments(40, [comment(41, { parent: 40 }), comment(42, { parent: 40, at: "2026-12-10T10:01:00.000Z" })]);
    bc.fail.add("/my/readings.json");
    await runDurableObjectAlarm(stub());

    const acct = await env.DB.prepare("SELECT status, status_detail FROM accounts").first<{ status: string; status_detail: string }>();
    expect(acct).toMatchObject({ status: "error" });
    expect(acct!.status_detail).toContain("HTTP 500");
    expect(await runInDurableObject(stub(), async (_o: AccountPoller, state) => [
      await state.storage.get(`seat:${first!.id}`),
      await state.storage.get(`seat:${second!.id}`),
    ])).toEqual(before);

    bc.fail.clear();
    await runDurableObjectAlarm(stub());
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first())!.n).toBe(4);
  });

  it("disconnecting forgets the grant and keeps the items", async () => {
    bc.unreads = [note(4, { type: "Assignment", thread: 40 })];
    await signIn();
    await runDurableObjectAlarm(stub());
    expect((await call(`/api/accounts/${ACCOUNT_ID}/disconnect`, { method: "POST", body: "{}" })).status).toBe(200);
    expect(await runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.get("grant"))).toBeUndefined();
    expect((await env.DB.prepare("SELECT status FROM accounts").first())!.status).toBe("disconnected");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first())!.n).toBe(1);
  });

  it("does not reconcile a staged sign-in as a missing grant", async () => {
    await signIn();
    await stub().disconnect();
    await env.DB.prepare("UPDATE accounts SET status = 'ok', status_detail = NULL, disconnected_at = NULL WHERE id = ?").bind(ACCOUNT_ID).run();
    const seat = bc.accounts[0]!;
    await stub().stageSignIn({
      accountId: ACCOUNT_ID,
      token: { access_token: "staged-access", refresh_token: "staged-refresh", expires_in: 1209600 },
      identityId: String(IDENTITY.id),
      identityName: "Owner Example",
      identityEmail: "owner@example.com",
      seats: [{ accountId: seat.id, name: seat.name, href: seat.href, personId: OWNER.id, personSgid: OWNER.attachable_sgid }],
    }, "staged-attempt");

    const listed = (await (await call("/api/accounts")).json()) as { accounts: Array<Record<string, any>> };
    expect(listed.accounts[0]).toMatchObject({ status: "ok", poller: { connected: false, pendingSignIn: true } });
    await worker.scheduled(createScheduledController(), env);
    expect((await env.DB.prepare("SELECT status FROM accounts").first())!.status).toBe("ok");

    await stub().commitSignIn("staged-attempt", { label: seat.name, hookPath: "staged-hook" });
    expect(await stub().status()).toMatchObject({ connected: true, pendingSignIn: false });
    expect((await env.DB.prepare("SELECT status FROM accounts").first())!.status).toBe("ok");
  });

  it("only the latest OAuth attempt can commit or cancel its staged grant", async () => {
    await signIn();
    const seat = bc.accounts[0]!;
    const input = {
      accountId: ACCOUNT_ID,
      token: { access_token: "new-access", refresh_token: "new-refresh", expires_in: 1209600 },
      identityId: String(IDENTITY.id),
      identityName: "Owner Example",
      identityEmail: "owner@example.com",
      seats: [{ accountId: seat.id, name: "Newest account", href: seat.href, personId: OWNER.id, personSgid: OWNER.attachable_sgid }],
    };
    await stub().stageSignIn({ ...input, seats: [{ ...input.seats[0]!, name: "Older account" }] }, "older-attempt");
    await stub().stageSignIn(input, "newer-attempt");

    // Settle the RPC promise here rather than handing the workerd thenable to `rejects`, which leaves it reported as unhandled.
    const superseded = await stub()
      .commitSignIn("older-attempt", { label: "Older account", hookPath: "older-hook" })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(String(superseded)).toMatch(/superseded/);
    expect(await stub().cancelSignIn("older-attempt")).toBe(false);
    expect((await env.DB.prepare("SELECT label FROM accounts WHERE id = ?").bind(ACCOUNT_ID).first())!.label).toBe("Honcho Design");
    await stub().commitSignIn("newer-attempt", { label: "Newest account", hookPath: "newer-hook" });

    expect(await stub().status()).toMatchObject({ connected: true, pendingSignIn: false, seats: ["Newest account"] });
    expect((await env.DB.prepare("SELECT label FROM accounts WHERE id = ?").bind(ACCOUNT_ID).first())!.label).toBe("Newest account");
  });

  it("the Accounts list reconciles a connected row whose poller grant is gone", async () => {
    await signIn();
    await runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.deleteAll());

    const listed = (await (await call("/api/accounts")).json()) as { accounts: Array<Record<string, any>> };

    expect(listed.accounts[0]).toMatchObject({ status: "disconnected", poller: { connected: false } });
    expect(listed.accounts[0]!.disconnected_at).not.toBeNull();
    expect((await env.DB.prepare("SELECT status FROM accounts").first())!.status).toBe("disconnected");
  });

  it("preserves reauth when the poller has no grant", async () => {
    await signIn();
    await runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.deleteAll());
    await env.DB.prepare("UPDATE accounts SET status = 'reauth', status_detail = 'Account storage was upgraded; sign in again' WHERE id = ?").bind(ACCOUNT_ID).run();

    const listed = (await (await call("/api/accounts")).json()) as { accounts: Array<Record<string, any>> };
    expect(listed.accounts[0]).toMatchObject({ status: "reauth", status_detail: "Account storage was upgraded; sign in again" });
    await worker.scheduled(createScheduledController(), env);

    expect(await env.DB.prepare("SELECT status, status_detail FROM accounts").first()).toEqual({
      status: "reauth",
      status_detail: "Account storage was upgraded; sign in again",
    });
  });

  it("disconnecting during a read commits no items or replacement alarm", async () => {
    await signIn();
    bc.unreads = [note(4, { type: "Assignment", thread: 40 })];
    const realFetch = bc.fetch;
    let releaseRead!: () => void;
    const readReleased = new Promise<void>((resolve) => { releaseRead = resolve; });
    let reportReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => { reportReadStarted = resolve; });
    bc.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      if (new URL(request.url).pathname.endsWith("/my/readings.json")) {
        reportReadStarted();
        await readReleased;
      }
      return realFetch(input, init);
    };

    await runInDurableObject(stub(), async (poller: AccountPoller) => {
      const alarm = poller.alarm();
      await readStarted;
      const disconnect = poller.disconnect();
      releaseRead();
      await Promise.all([alarm, disconnect]);
    });

    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first())!.n).toBe(0);
    expect((await stub().status()).connected).toBe(false);
    expect(await runDurableObjectAlarm(stub())).toBe(false);
  });
});

describe("only unread notifications reach the tray", () => {
  const historyItem = (key: string, thread: number): NewItem => ({
    externalKey: key,
    kind: "assignment",
    kindLabel: "assigned you",
    accountLabel: "Honcho Design",
    authorId: "2002",
    authorName: "Jane Doe",
    authorEmail: "jane@corp.example",
    authorRole: "team",
    title: `old ${key}`,
    text: "",
    textIsExcerpt: true,
    url: null,
    containerId: String(PROJECT),
    containerName: "The Leto Laptop",
    threadKey: `basecamp:${ACCOUNT}:${PROJECT}:${thread}`,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const itemState = async (key: string) =>
    env.DB.prepare("SELECT id, state, outcome FROM items WHERE external_key = ?").bind(key).first<{ id: number; state: string; outcome: string | null }>();
  const openKeys = async () => {
    const data = (await (await call("/api/items?view=open")).json()) as { items: Array<{ external_key: string }> };
    return data.items.map((item) => item.external_key);
  };
  it("never imports the account's read history on the first read", async () => {
    bc.unreads = [note(3, { type: "Assignment", thread: 30, title: "Ship the deck" })];
    bc.reads = [note(1, { type: "Assignment", thread: 10, unread: false }), note(2, { thread: 20, anchor: 21, unread: false })];
    bc.setComments(20, [comment(21, { parent: 20 })]);
    await signIn();
    await runDurableObjectAlarm(stub());
    const data = (await (await call("/api/items?view=open")).json()) as { items: Array<{ title: string }> };
    expect(data.items.map((i) => i.title)).toEqual(["Ship the deck"]);
  });

  it("does not import activity read in Basecamp before a notification becomes unread again", async () => {
    bc.unreads = [note(2, { thread: 20, anchor: 21 })];
    bc.setComments(20, [comment(21, { parent: 20 })]);
    await signIn();
    await runDurableObjectAlarm(stub());
    const initiallyUnread = await openKeys();

    bc.unreads = [];
    bc.reads = [note(2, { thread: 20, anchor: 21, unread: false, at: "2026-12-10T11:00:00.000Z" })];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(29, { parent: 20 })]);
    await runDurableObjectAlarm(stub());
    const afterBasecampRead = await openKeys();

    bc.reads = [];
    bc.unreads = [note(2, { thread: 20, anchor: 30, at: "2026-12-10T12:00:00.000Z" })];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(29, { parent: 20 }), comment(30, { parent: 20 })]);
    await runDurableObjectAlarm(stub());
    const afterUnreadAgain = await openKeys();

    expect(initiallyUnread).toEqual(["comment:21"]);
    expect(afterBasecampRead).toEqual(["comment:21"]);
    expect(afterUnreadAgain).toEqual(["comment:21", "comment:30"]);
  });

  it("uses the re-unread notification's anchor when a sibling keeps the thread unread", async () => {
    bc.unreads = [note(2, { thread: 20, anchor: 21 }), note(3, { thread: 20, anchor: 21 })];
    bc.setComments(20, [comment(21, { parent: 20 })]);
    await signIn();
    await runDurableObjectAlarm(stub());
    const initiallyUnread = await openKeys();

    bc.unreads = [note(3, { thread: 20, anchor: 21 })];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(29, { parent: 20 })]);
    await runDurableObjectAlarm(stub());
    const whileSiblingRemains = await openKeys();

    bc.unreads = [
      note(3, { thread: 20, anchor: 21 }),
      note(2, { thread: 20, anchor: 30, at: "2026-12-10T12:00:00.000Z" }),
    ];
    bc.setComments(20, [comment(21, { parent: 20 }), comment(29, { parent: 20 }), comment(30, { parent: 20 })]);
    await runDurableObjectAlarm(stub());
    const afterUnreadAgain = await openKeys();

    expect(initiallyUnread).toEqual(["comment:21"]);
    expect(whileSiblingRemains).toEqual(["comment:21"]);
    expect(afterUnreadAgain).toEqual(["comment:21", "comment:30"]);
  });

  it("reads each sibling chat notification from its own cursor boundary", async () => {
    bc.unreads = [note(5, { type: "Chat", thread: 77, anchor: 200, path: "chats", section: "chats" })];
    bc.setLines(77, [line(200)]);
    await signIn();
    await runDurableObjectAlarm(stub());

    bc.pageSize = 2;
    bc.unreads = [
      note(5, { type: "Chat", thread: 77, anchor: 250, path: "chats", section: "chats", at: "2026-12-10T11:00:00.000Z" }),
      note(6, { type: "Chat", thread: 77, anchor: 150, path: "chats", section: "chats", at: "2026-12-10T12:00:00.000Z" }),
    ];
    bc.setLines(77, [150, 175, 200, 225, 250].map((id) => line(id)));
    await runDurableObjectAlarm(stub());

    const keys = await openKeys();
    expect([...keys].sort()).toEqual(["line:150", "line:175", "line:200", "line:225", "line:250"]);
  });

  it("refuses imported-history clearing when the account is not polling", async () => {
    await signIn();
    await stub().disconnect();
    const response = await call(`/api/accounts/${ACCOUNT_ID}/clear-imported-history`, { method: "POST", body: "{}" });
    expect(response.status).toBe(409);
  });

  it("clears imported history through the account action and reopens only current unread items", async () => {
    bc.unreads = [
      note(3, { type: "Assignment", thread: 30, title: "Ship the deck" }),
      note(4, { thread: 40, anchor: 41 }),
    ];
    bc.setComments(40, [comment(41, { parent: 40 })]);
    await signIn();
    await runDurableObjectAlarm(stub());
    await insertItems(env.DB, "owner", ACCOUNT_ID, "basecamp", [
      historyItem("reading:1:old", 10),
      historyItem("reading:2:deferred", 20),
      historyItem("reading:5:done", 50),
    ]);
    const deferred = (await itemState("reading:2:deferred"))!;
    expect((await call(`/api/items/${deferred.id}/defer`, { method: "POST", body: JSON.stringify({ until: new Date(Date.now() + 86400000).toISOString() }) })).status).toBe(200);
    const done = (await itemState("reading:5:done"))!;
    expect((await call(`/api/items/${done.id}/done`, { method: "POST", body: "{}" })).status).toBe(200);
    bc.calls = [];

    const cleared = await call(`/api/accounts/${ACCOUNT_ID}/clear-imported-history`, { method: "POST", body: "{}" });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ ok: true, cleared: 3 });
    expect(await itemState("reading:1:old")).toMatchObject({ state: "processed", outcome: "dismissed" });
    expect(await itemState("reading:2:deferred")).toMatchObject({ state: "deferred" });
    expect(await itemState("reading:5:done")).toMatchObject({ state: "processed", outcome: "done" });
    expect(bc.calls.filter((request) => !request.startsWith("GET "))).toEqual([]);

    await runDurableObjectAlarm(stub());

    expect(bc.calls.filter((request) => !request.startsWith("GET "))).toEqual([]);
    expect(await itemState("reading:3:2026-12-10T10:00:01.000Z")).toMatchObject({ state: "open", outcome: null });
    expect(await itemState("comment:41")).toMatchObject({ state: "open", outcome: null });
    expect(await itemState("reading:1:old")).toMatchObject({ state: "processed", outcome: "dismissed" });
    const current = (await itemState("comment:41"))!;
    const currentDetail = (await (await call(`/api/items/${current.id}`)).json()) as { ledger: Array<{ event: string; via: string | null; reason: string | null }> };
    expect(currentDetail.ledger.map((line) => [line.event, line.via, line.reason])).toEqual([
      ["received", null, null],
      ["dismissed", "clear-history", IMPORTED_HISTORY_REASON],
      ["reopened", "source", null],
    ]);
    const old = (await itemState("reading:1:old"))!;
    expect((await call(`/api/items/${old.id}/undo`, { method: "POST", body: "{}" })).status).toBe(200);
    expect(await itemState("reading:1:old")).toMatchObject({ state: "open", outcome: null });

    const again = await call(`/api/accounts/${ACCOUNT_ID}/clear-imported-history`, { method: "POST", body: "{}" });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, cleared: 3 });
    await runDurableObjectAlarm(stub());
    expect(await itemState("reading:3:2026-12-10T10:00:01.000Z")).toMatchObject({ state: "open", outcome: null });
    expect(await itemState("comment:41")).toMatchObject({ state: "open", outcome: null });
    expect(await itemState("reading:1:old")).toMatchObject({ state: "processed", outcome: "dismissed" });
  });
});

describe("the tray API", () => {
  it("records whether Done happened from the tray or after Open", async () => {
    bc.unreads = [note(1, { type: "Assignment", thread: 10 }), note(2, { type: "Assignment", thread: 20 })];
    await signIn();
    await runDurableObjectAlarm(stub());
    const items = ((await (await call("/api/items")).json()) as { items: Array<{ id: number }> }).items;

    expect((await call(`/api/items/${items[0]!.id}/done`, { method: "POST", body: "{}" })).status).toBe(200);
    expect((await call(`/api/items/${items[1]!.id}/done`, { method: "POST", body: JSON.stringify({ via: "source" }) })).status).toBe(200);

    const tray = (await (await call(`/api/items/${items[0]!.id}`)).json()) as { ledger: Array<{ event: string; via: string | null }> };
    const source = (await (await call(`/api/items/${items[1]!.id}`)).json()) as { ledger: Array<{ event: string; via: string | null }> };
    expect(tray.ledger.at(-1)).toMatchObject({ event: "done", via: "tray" });
    expect(source.ledger.at(-1)).toMatchObject({ event: "done", via: "source" });
  });

  it("pages every list and keeps older Processed actions reachable", async () => {
    bc.unreads = [note(1, { type: "Assignment", thread: 10 }), note(2, { type: "Assignment", thread: 20 }), note(3, { type: "Assignment", thread: 30 })];
    await signIn();
    await runDurableObjectAlarm(stub());
    const firstOpen = (await (await call("/api/items?limit=2")).json()) as { items: Array<{ id: number }>; has_more: boolean };
    const remaining = (await (await call("/api/items?limit=2&offset=2")).json()) as { items: Array<{ id: number }>; has_more: boolean };
    expect(firstOpen.items).toHaveLength(2);
    expect(firstOpen.has_more).toBe(true);
    expect(remaining.items).toHaveLength(1);
    expect(remaining.has_more).toBe(false);
    expect(firstOpen.items.map((item) => item.id)).not.toContain(remaining.items[0]!.id);
    const ids = [...firstOpen.items, ...remaining.items].map((item) => item.id);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect((await call(`/api/items/${id}/done`, { method: "POST", body: "{}" })).status).toBe(200);

    const first = (await (await call("/api/items?view=processed&limit=2")).json()) as { items: Array<{ id: number }>; has_more: boolean };
    const second = (await (await call("/api/items?view=processed&limit=2&offset=2")).json()) as { items: Array<{ id: number }>; has_more: boolean };
    expect(first.items).toHaveLength(2);
    expect(first.has_more).toBe(true);
    expect(second.items).toHaveLength(1);
    expect(second.has_more).toBe(false);
    expect(first.items.map((item) => item.id)).not.toContain(second.items[0]!.id);
    expect((await call(`/api/items/${second.items[0]!.id}`)).status).toBe(200);
    expect((await call(`/api/items/${second.items[0]!.id}/undo`, { method: "POST", body: "{}" })).status).toBe(200);
  });

  it("runs Done, Defer, Drop, Mute and Undo over HTTP", async () => {
    bc.unreads = [note(1, { type: "Assignment", thread: 10 }), note(2, { type: "Assignment", thread: 20 }), note(3, { type: "Assignment", thread: 30 })];
    await signIn();
    await runDurableObjectAlarm(stub());
    const list = async (view: string) => ((await (await call(`/api/items?view=${view}`)).json()) as { items: Array<{ id: number }> }).items;
    const [a, b, c] = await list("open");
    expect((await call(`/api/items/${a!.id}/done`, { method: "POST", body: "{}" })).status).toBe(200);
    expect((await call(`/api/items/${b!.id}/defer`, { method: "POST", body: JSON.stringify({ until: new Date(Date.now() + 86400000).toISOString() }) })).status).toBe(200);
    expect((await call(`/api/items/${c!.id}/mute`, { method: "POST", body: JSON.stringify({ scope: "nonsense" }) })).status).toBe(400);
    expect((await call(`/api/items/${c!.id}/drop`, { method: "POST", body: JSON.stringify({ reason: "noise" }) })).status).toBe(200);
    expect(await list("open")).toEqual([]);
    expect(await list("deferred")).toHaveLength(1);
    expect(await list("processed")).toHaveLength(2);
    expect((await call(`/api/items/${a!.id}/done`, { method: "POST", body: "{}" })).status).toBe(409);
    expect((await call(`/api/items/${a!.id}/undo`, { method: "POST", body: "{}" })).status).toBe(200);
    const detail = (await (await call(`/api/items/${a!.id}`)).json()) as { ledger: Array<{ event: string }> };
    expect(detail.ledger.map((l) => l.event)).toEqual(["received", "done", "reopened"]);
    expect((await call(`/api/items/999999/done`, { method: "POST", body: "{}" })).status).toBe(404);
  });

  it("reports configuration presence only, never a value", async () => {
    const before = (await (await call("/api/doctor")).json()) as { config: Record<string, unknown> };
    expect(before.config).toMatchObject({ basecamp_app: false, agent_emails: 0 });
    await setUp();
    const res = await call("/api/doctor");
    const text = await res.text();
    expect(JSON.parse(text).config).toEqual({
      access: true,
      owner_email: true,
      token_key: true,
      basecamp_app: true,
      github_app: false,
      agent_emails: 1,
    });
    expect(text).not.toContain(CLIENT_SECRET);
    expect(text).not.toContain(env.TOKEN_KEY!);
  });
});

describe("in-app setup", () => {
  it("connecting Basecamp needs the app entered on the Accounts page first", async () => {
    const res = await call("/oauth/basecamp/start");
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("Accounts page");
  });

  it("treats an unsealed client secret as not configured", async () => {
    await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES ('owner', 'owner@example.com', '2026-12-10T00:00:00.000Z')").run();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO settings (user_id, key, value, sealed, updated_at) VALUES ('owner', 'basecamp.client_id', ?, 0, '2026-12-10T00:00:00.000Z')").bind(CLIENT_ID),
      env.DB.prepare("INSERT INTO settings (user_id, key, value, sealed, updated_at) VALUES ('owner', 'basecamp.client_secret', ?, 0, '2026-12-10T00:00:00.000Z')").bind(CLIENT_SECRET),
    ]);
    const settings = (await (await call("/api/settings")).json()) as { basecamp: { configured: boolean } };
    expect(settings.basecamp.configured).toBe(false);
    const start = await call("/oauth/basecamp/start");
    expect(start.status).toBe(409);
    expect(await start.text()).toContain("not set up yet");
    const replace = await call("/api/settings/basecamp", { method: "POST", body: JSON.stringify({ client_id: CLIENT_ID, client_secret: "replacement-secret-123456789" }) });
    expect(replace.status).toBe(400);
    expect(((await replace.json()) as { error: string }).error).toContain("not sealed");
    expect(bc.tokenCalls).toEqual([]);
  });

  it("stores the client secret sealed and never returns it", async () => {
    await setUp();
    const settings = (await (await call("/api/settings")).json()) as Record<string, any>;
    expect(settings).toEqual({
      basecamp: { configured: true, client_id: CLIENT_ID, updated_at: expect.any(String) },
      github: { configured: false, client_id: null, updated_at: null },
      agent_emails: ["agent@example.com"],
      basecamp_redirect_uri: "https://onetray.app/oauth/basecamp/callback",
      github_redirect_uri: "https://onetray.app/oauth/github/callback",
    });
    expect(JSON.stringify(settings)).not.toContain(CLIENT_SECRET);
    const rows = await env.DB.prepare("SELECT key, value, sealed FROM settings ORDER BY key").all<{ key: string; value: string; sealed: number }>();
    const secret = rows.results.find((r) => r.key === "basecamp.client_secret")!;
    expect(secret.sealed).toBe(1);
    expect(secret.value).toMatch(/^v1\./);
    expect(JSON.stringify(rows.results)).not.toContain(CLIENT_SECRET);
    expect(await decryptStored(secret.value)).toBe(CLIENT_SECRET);
    await expect(decryptStored(tamper(secret.value))).rejects.toThrow();
  });

  it("refuses to replace a saved Basecamp app", async () => {
    await setUp();
    const res = await call("/api/settings/basecamp", {
      method: "POST",
      body: JSON.stringify({ client_id: "second-client-id", client_secret: "another-client-secret-9876543210" }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("already saved");
    const settings = (await (await call("/api/settings")).json()) as { basecamp: { client_id: string } };
    expect(settings.basecamp.client_id).toBe(CLIENT_ID);
  });

  it("refuses malformed values, and the owner's own email as an agent seat", async () => {
    const bad = await call("/api/settings/basecamp", { method: "POST", body: JSON.stringify({ client_id: "x", client_secret: "y" }) });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain("client ID");
    expect((await call("/api/settings/agents", { method: "POST", body: JSON.stringify({ emails: "not-an-email" }) })).status).toBe(400);
    expect((await call("/api/settings/agents", { method: "POST", body: JSON.stringify({ emails: "owner@example.com" }) })).status).toBe(400);
    expect((await call("/api/settings/agents", { method: "POST", body: JSON.stringify({ emails: "" }) })).status).toBe(200);
    expect((await call("/api/settings", { anonymous: true })).status).toBe(403);
  });

  it("an agent seat set in the app labels its items", async () => {
    bc.unreads = [note(1, { type: "Assignment", thread: 10, who: { id: 4004, name: "firstmate", email_address: "agent@example.com" } })];
    await signIn();
    await runDurableObjectAlarm(stub());
    expect((await env.DB.prepare("SELECT author_role FROM items").first())!.author_role).toBe("agent");
  });
});

describe("webhooks and the cron", () => {
  it("a webhook with the right path wakes the poller; anything else is not found", async () => {
    await signIn();
    await runDurableObjectAlarm(stub());
    const row = await env.DB.prepare("SELECT hook_path FROM accounts").first<{ hook_path: string }>();
    expect((await SELF.fetch(`${ORIGIN}/hooks/basecamp/${ACCOUNT_ID}/wrong`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await SELF.fetch(`${ORIGIN}/hooks/basecamp/nobody/${row!.hook_path}`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await SELF.fetch(`${ORIGIN}/hooks/basecamp/${ACCOUNT_ID}/${row!.hook_path}/extra`, { method: "POST", body: "{}" })).status).toBe(404);
    await runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.setAlarm(Date.now() + 60_000));
    const hit = await SELF.fetch(`${ORIGIN}/hooks/basecamp/${ACCOUNT_ID}/${row!.hook_path}`, {
      method: "POST",
      body: JSON.stringify({ kind: "comment_created", recording: { id: 1 } }),
    });
    expect(hit.status).toBe(204);
    const at = await runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.getAlarm());
    expect(at! - Date.now()).toBeLessThan(10_000);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first())!.n).toBe(0); // a hook never makes an item
  });

  it("redacts the webhook capability from failure logs", async () => {
    await signIn();
    const row = await env.DB.prepare("SELECT hook_path FROM accounts").first<{ hook_path: string }>();
    const failingEnv = new Proxy(env, {
      get(target, property) {
        if (property === "ACCOUNT") {
          return {
            idFromName: () => ({}),
            get: () => ({ wake: async () => { throw new Error("wake failed"); } }),
          };
        }
        return Reflect.get(target, property);
      },
    });
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await worker.fetch(new Request(`${ORIGIN}/hooks/basecamp/${ACCOUNT_ID}/${row!.hook_path}`, { method: "POST" }), failingEnv);
      expect(response.status).toBe(500);
      const output = logged.mock.calls.flat().join(" ");
      expect(output).toContain(`/hooks/basecamp/${ACCOUNT_ID}/[redacted]`);
      expect(output).not.toContain(row!.hook_path);
    } finally {
      logged.mockRestore();
    }
  });

  it("checks the current identity before registering any webhook", async () => {
    await signIn();
    bc.identity = { ...IDENTITY, email_address: "someone@example.com" };
    const res = await call(`/api/accounts/${ACCOUNT_ID}/webhooks`, { method: "POST", body: "{}" });
    expect(res.status).toBe(500);
    expect([...bc.hooks.values()].flat()).toHaveLength(0);
    expect((await env.DB.prepare("SELECT status FROM accounts").first())!.status).toBe("reauth");
  });

  it("registers every project across repeated API calls at the seat limit", async () => {
    seats(10);
    bc.projects = [{ id: PROJECT, name: "The Leto Laptop" }, { id: PROJECT + 1, name: "Another Project" }];
    await signIn();
    let calls = 0;
    let left = -1;
    do {
      const response = await call(`/api/accounts/${ACCOUNT_ID}/webhooks`, { method: "POST", body: "{}" });
      expect(response.status).toBe(200);
      left = ((await response.json()) as WebhookProgress).left;
      calls++;
    } while (left > 0 && calls < 10);
    expect(calls).toBeGreaterThan(1);
    expect(left).toBe(0);
    expect(bc.hooks.size).toBe(20);
    expect([...bc.hooks.values()].every((hooks) => hooks.length === 1)).toBe(true);
  });

  it("returns bounded progress when a webhook list exceeds its page cap", async () => {
    await signIn();
    bc.pageSize = 1;
    bc.hooks.set(
      `${bc.accounts[0]!.id}:${PROJECT}`,
      Array.from({ length: 4 }, (_, i) => ({ id: 700 + i, payload_url: `https://example.com/hook-${i}` })),
    );

    const response = await call(`/api/accounts/${ACCOUNT_ID}/webhooks`, { method: "POST", body: "{}" });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ added: 0, present: 0, refused: 0, left: 1 });
  });

  it("returns a bounded no-progress result for a project-heavy grant", async () => {
    seats(10);
    bc.projects = Array.from({ length: 10 }, (_, i) => ({ id: PROJECT + i, name: `Project ${i + 1}` }));
    bc.pageSize = 1;
    await signIn();
    let result: WebhookProgress = { added: 0, present: 0, refused: 0, newlyRefused: 0, left: 1 };
    let calls = 0;
    do {
      const response = await call(`/api/accounts/${ACCOUNT_ID}/webhooks`, { method: "POST", body: "{}" });
      expect(response.status).toBe(200);
      result = (await response.json()) as WebhookProgress;
      calls++;
    } while (result.left > 0 && (result.added > 0 || result.newlyRefused > 0) && calls < 20);
    expect(calls).toBeLessThan(20);
    expect(result.left).toBeGreaterThan(0);
    expect(result).toMatchObject({ added: 0, newlyRefused: 0 });
  });

  it("remembers refused projects and continues to later addable projects", async () => {
    const refused = Array.from({ length: 43 }, (_, i) => PROJECT + i);
    const addable = PROJECT + 100;
    bc.projects = [...refused.map((id) => ({ id, name: `Refused ${id}` })), { id: addable, name: "Addable" }];
    bc.failStatus = 403;
    for (const id of refused) bc.fail.add(`/buckets/${id}/webhooks.json`);
    await signIn();
    let calls = 0;
    let result: WebhookProgress = { added: 0, present: 0, refused: 0, newlyRefused: 0, left: 1 };
    do {
      const response = await call(`/api/accounts/${ACCOUNT_ID}/webhooks`, { method: "POST", body: "{}" });
      expect(response.status).toBe(200);
      result = (await response.json()) as WebhookProgress;
      calls++;
    } while (result.left > 0 && calls < 10);
    expect(calls).toBeGreaterThan(1);
    expect(result).toMatchObject({ added: 1, present: 0, refused: 43, left: 0 });
    expect([...bc.hooks.values()].flat()).toHaveLength(1);
    const again = (await (await call(`/api/accounts/${ACCOUNT_ID}/webhooks`, { method: "POST", body: "{}" })).json()) as Record<string, number>;
    expect(again).toMatchObject({ added: 0, present: 1, refused: 43, left: 0 });
    expect([...bc.hooks.values()].flat()).toHaveLength(1);
  });

  it("registers wake webhooks only when the owner asks, once per project", async () => {
    await signIn();
    const res = (await (await call(`/api/accounts/${ACCOUNT_ID}/webhooks`, { method: "POST", body: "{}" })).json()) as Record<string, number>;
    expect(res).toMatchObject({ added: 1, present: 0, refused: 0, left: 0 });
    const again = (await (await call(`/api/accounts/${ACCOUNT_ID}/webhooks`, { method: "POST", body: "{}" })).json()) as Record<string, number>;
    expect(again).toMatchObject({ added: 0, present: 1 });
    const hooks = [...bc.hooks.values()].flat();
    expect(hooks).toHaveLength(1);
    expect(hooks[0]!.payload_url).toMatch(new RegExp(`^https://onetray\\.app/hooks/basecamp/${ACCOUNT_ID}/[A-Za-z0-9_-]{20,}$`));
  });

  it("the cron re-arms a lost alarm and reopens deferred items that are due", async () => {
    bc.unreads = [note(1, { type: "Assignment", thread: 10 })];
    await signIn();
    await runDurableObjectAlarm(stub());
    await runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.deleteAlarm());
    const id = ((await env.DB.prepare("SELECT id FROM items").first()) as { id: number }).id;
    await env.DB.prepare("UPDATE items SET state = 'deferred', defer_until = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(id).run();
    await worker.scheduled(createScheduledController(), env);
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect((await env.DB.prepare("SELECT state FROM items").first())!.state).toBe("open");
  });

  it("the cron reconciles a connected D1 row whose poller grant is gone", async () => {
    await signIn();
    await runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.deleteAll());
    expect((await env.DB.prepare("SELECT status FROM accounts").first())!.status).toBe("ok");

    await worker.scheduled(createScheduledController(), env);

    expect((await env.DB.prepare("SELECT status FROM accounts").first())!.status).toBe("disconnected");
    expect(await runDurableObjectAlarm(stub())).toBe(false);
  });
});
