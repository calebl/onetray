/**
 * Command-line sign-ins end to end, inside workerd: the device login approved on /device, token scope (a token
 * reads only the stream of the user who approved it), revocation, the cursor stream with replay (nothing lost,
 * nothing doubled), the 410 on a trimmed cursor, acknowledgements, and the rate limits on /cli.
 * User A is the owner; user B is a second `users` row inserted directly. Nothing reaches the network.
 */
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertItems, markDone, mute, upsertAccount } from "../src/db";
import type { NewItem } from "../src/items";
import { TRIMMED_THROUGH_KEY } from "../src/stream";
import { bootstrapOwner, newUserId } from "../src/users";
import { resetDb } from "./reset";

const ORIGIN = "https://onetray.app";

interface Person {
  userId: string;
  email: string;
  account: string;
}

const A: Person = { userId: "owner", email: "owner@example.com", account: "owner~basecamp-9999999" };
const B_ID = newUserId();
const B: Person = { userId: B_ID, email: "b@example.com", account: `${B_ID}~basecamp-8888888` };

let keys: CryptoKeyPair;
let jwk: JsonWebKey & { kid: string };
let ip: string;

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

/** A browser request signed in through Access as `email`. */
async function browser(email: string | null, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (email) headers.set("cf-access-jwt-assertion", await jwt(email));
  return SELF.fetch(`${ORIGIN}${path}`, { ...init, headers, redirect: "manual" });
}

/** A terminal's request to /cli, from this test's client address, with a token when given. */
async function terminal(path: string, init: RequestInit & { token?: string; from?: string } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", init.from ?? ip);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return SELF.fetch(`${ORIGIN}${path}`, { ...init, headers });
}

const post = (path: string, body: unknown, init: { token?: string; from?: string } = {}) => terminal(path, { method: "POST", body: JSON.stringify(body), ...init });

interface Started {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

async function startLogin(label = "laptop: onetray follow"): Promise<Started> {
  const res = await post("/cli/v1/device", { label });
  expect(res.status).toBe(200);
  return (await res.json()) as Started;
}

/** The approval page's form post, from the page's own origin. */
function decide(email: string, code: string, decision: string, origin: string | null = ORIGIN): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (origin) headers.origin = origin;
  return browser(email, "/device", { method: "POST", headers, body: new URLSearchParams({ code, decision }).toString() });
}

async function poll(deviceCode: string): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  // Each poll is a fresh one as far as the interval goes: the device login's last poll is moved back first.
  await env.DB.prepare("UPDATE device_codes SET last_polled_at = NULL").run();
  const res = await post("/cli/v1/device/token", { device_code: deviceCode });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, headers: res.headers };
}

/** The whole device login for `who`: start, approve on /device, collect. */
async function signIn(who: Person, label = `${who.userId} terminal`): Promise<{ token: string; refresh: string; tokenId: string }> {
  const started = await startLogin(label);
  expect((await decide(who.email, started.user_code, "approve")).status).toBe(200);
  const r = await poll(started.device_code);
  expect(r.status).toBe(200);
  return { token: String(r.body.access_token), refresh: String(r.body.refresh_token), tokenId: String(r.body.token_id) };
}

/** The refresh exchange: a new access and refresh token for the old refresh token. */
async function refresh(refreshToken: string, grantType = "refresh_token"): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await post("/cli/v1/token", { grant_type: grantType, refresh_token: refreshToken });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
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
    title: `Re: ${key}`,
    text: `text of ${key}`,
    textIsExcerpt: false,
    url: "https://3.basecamp.com/1/buckets/5/todos/20#__recording_21",
    containerId: "5",
    containerName: "Leto",
    threadKey: `basecamp:1:5:${key}`,
    createdAt: "2026-12-10T10:00:00.000Z",
    ...o,
  };
}

async function account(who: Person): Promise<void> {
  await upsertAccount(env.DB, who.userId, {
    id: who.account,
    source: "basecamp",
    identityId: who.account.split("-").pop()!,
    identityName: who.email,
    identityEmail: who.email,
    label: "Honcho Design",
    hookPath: `hook-${who.userId}-0123456789abcdef`,
  });
}

async function store(who: Person, ...items: NewItem[]): Promise<void> {
  await insertItems(env.DB, who.userId, who.account, "basecamp", items);
}

async function idOf(who: Person, key: string): Promise<number> {
  const r = await env.DB.prepare("SELECT id FROM items WHERE user_id = ? AND external_key = ?").bind(who.userId, key).first<{ id: number }>();
  return r!.id;
}

interface Page {
  events: Array<{ seq: number; event: string; via: string | null; item: { id: number; external_key: string; kind: string; text: string; state: string } }>;
  head: number;
  next: number;
  has_more: boolean;
  kept_after: number;
}

async function events(token: string, after: number, limit = 50): Promise<Page> {
  const res = await terminal(`/cli/v1/events?after=${after}&limit=${limit}`, { token });
  expect(res.status).toBe(200);
  return (await res.json()) as Page;
}

/** Follow the stream from `after` to its head, page by page, as the terminal does. */
async function drain(token: string, after: number, limit: number): Promise<{ seen: Page["events"]; cursor: number }> {
  const seen: Page["events"] = [];
  let cursor = after;
  for (let i = 0; i < 100; i++) {
    const page = await events(token, cursor, limit);
    seen.push(...page.events);
    expect(page.next).toBeGreaterThanOrEqual(cursor);
    cursor = page.next;
    if (!page.has_more) return { seen, cursor };
  }
  throw new Error("the stream never reached its head");
}

const label = (e: Page["events"][number]) => `${e.event}${e.via ? `/${e.via}` : ""}:${e.item.external_key}`;

beforeEach(async () => {
  await resetDb();
  await bootstrapOwner(env.DB, A.email);
  await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, '2026-12-10T00:00:00.000Z')").bind(B.userId, B.email).run();
  await account(A);
  await account(B);
  // A fresh client address per test: the rate limits count per address and outlive a test.
  ip = `198.51.100.${Math.floor(Math.random() * 250) + 1}-${crypto.randomUUID()}`;
  keys = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  jwk = { ...((await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey), kid: crypto.randomUUID() };
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host === "team.example.com") return Response.json({ keys: [jwk] });
    throw new Error(`unexpected fetch: ${url}`);
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("the device login", () => {
  it("signs a terminal in once the user approves its code on /device, and stores no usable secret", async () => {
    const started = await startLogin("laptop.local: onetray follow");
    expect(started.verification_uri).toBe("https://onetray.app/device");
    expect(started.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(started).toMatchObject({ expires_in: 600, interval: 5 });

    // Waiting: pending, then slow_down when the terminal polls faster than the interval.
    expect((await post("/cli/v1/device/token", { device_code: started.device_code })).status).toBe(400);
    const fast = await post("/cli/v1/device/token", { device_code: started.device_code });
    expect(await fast.json()).toEqual({ error: "slow_down" });
    expect((await poll(started.device_code)).body).toEqual({ error: "authorization_pending" });

    // The approval page is the Worker's, behind Access, and shows what is asking.
    expect((await browser(null, "/device")).status).toBe(403);
    const form = await browser(A.email, "/device");
    expect(form.status).toBe(200);
    expect(form.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    // A browser posts the same-origin Approve form with its real Origin only if the page's policy allows it;
    // under no-referrer it sends `Origin: null` and the anti-forgery check refuses the approval.
    expect(form.headers.get("referrer-policy")).not.toBe("no-referrer");
    expect(form.headers.get("referrer-policy")).toBe("same-origin");
    expect(await form.text()).toContain("Enter the code your terminal shows");
    const details = await browser(A.email, `/device?code=${started.user_code.toLowerCase().replace("-", " ")}`);
    expect(details.status).toBe(200);
    const page = await details.text();
    expect(page).toContain("laptop.local: onetray follow");
    expect(page).toContain("you (owner@example.com)");
    expect(page).toContain(started.user_code);

    expect((await decide(A.email, started.user_code, "approve")).status).toBe(200);
    const issued = await poll(started.device_code);
    expect(issued.status).toBe(200);
    expect(issued.body).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token_expires_in: 30 * 24 * 3600,
      scope: "read",
      user: { id: "owner", email: "owner@example.com" },
    });
    expect(issued.headers.get("cache-control")).toBe("no-store");
    const token = String(issued.body.access_token);
    const refreshToken = String(issued.body.refresh_token);
    expect(token).toMatch(/^ot_[A-Za-z0-9_-]{43}$/);
    expect(refreshToken).toMatch(/^otr_[A-Za-z0-9_-]{43}$/);

    // Collected once: the device code is consumed.
    expect((await poll(started.device_code)).body).toEqual({ error: "invalid_grant" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM device_codes").first<{ n: number }>())!.n).toBe(0);

    const who = await terminal("/cli/v1/whoami", { token });
    expect(who.status).toBe(200);
    expect(await who.json()).toMatchObject({ user: { id: "owner", email: "owner@example.com" }, token: { id: issued.body.token_id, label: "laptop.local: onetray follow", scopes: ["read"] } });

    // D1 holds only hashes.
    const rows = JSON.stringify([
      ...(await env.DB.prepare("SELECT * FROM api_tokens").all()).results,
      ...(await env.DB.prepare("SELECT * FROM api_token_hashes").all()).results,
    ]);
    for (const secret of [token, refreshToken, started.device_code]) {
      expect(rows).not.toContain(secret);
      expect(rows).not.toContain(secret.replace(/^otr?_/, ""));
    }
    expect(rows).toContain('"user_id":"owner"');
  });

  it("a denied, expired or unknown login issues nothing", async () => {
    const denied = await startLogin();
    expect((await decide(A.email, denied.user_code, "deny")).status).toBe(200);
    expect((await poll(denied.device_code)).body).toEqual({ error: "access_denied" });
    expect((await poll(denied.device_code)).body).toEqual({ error: "invalid_grant" });

    const late = await startLogin();
    await env.DB.prepare("UPDATE device_codes SET expires_at = '2000-01-01T00:00:00.000Z'").run();
    expect((await decide(A.email, late.user_code, "approve")).status).toBe(409);
    expect((await poll(late.device_code)).body).toEqual({ error: "expired_token" });

    expect((await poll("not-a-device-code")).body).toEqual({ error: "invalid_grant" });
    expect((await browser(A.email, "/device?code=BCDF-GHJK")).status).toBe(404);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens").first<{ n: number }>())!.n).toBe(0);
  });

  it("only this origin's own page can approve, and a code is decided once", async () => {
    const started = await startLogin();
    expect((await decide(A.email, started.user_code, "approve", null)).status).toBe(403);
    expect((await decide(A.email, started.user_code, "approve", "https://evil.example")).status).toBe(403);
    expect((await browser(null, "/device", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: `code=${started.user_code}&decision=approve` })).status).toBe(403);
    expect((await poll(started.device_code)).body).toEqual({ error: "authorization_pending" });

    expect((await decide(B.email, started.user_code, "approve")).status).toBe(200);
    expect((await decide(A.email, started.user_code, "approve")).status).toBe(409); // already decided, by B
    const issued = await poll(started.device_code);
    expect(issued.body).toMatchObject({ user: { id: B.userId, email: B.email } }); // the approver's token
  });

  it("issues nothing when the approving user is removed before the terminal collects", async () => {
    const started = await startLogin();
    expect((await decide(B.email, started.user_code, "approve")).status).toBe(200);
    // Removal deletes every row the user owns, their approved device login included, then the user.
    await env.DB.batch([
      ...["device_codes", "api_token_hashes", "api_tokens", "accounts"].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(B.userId)),
      env.DB.prepare("DELETE FROM users WHERE id = ?").bind(B.userId),
    ]);
    expect((await poll(started.device_code)).body).toEqual({ error: "invalid_grant" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens").first<{ n: number }>())!.n).toBe(0);
  });
});

describe("token scope", () => {
  it("each token reads only its own user's events, and never the website's API", async () => {
    await store(A, item("a1"), item("a2"));
    await store(B, item("b1"));
    const a = await signIn(A);
    const b = await signIn(B);

    const aSeen = (await events(a.token, 0)).events.map((e) => e.item.external_key);
    const bSeen = (await events(b.token, 0)).events.map((e) => e.item.external_key);
    expect(aSeen).toEqual(["a1", "a2"]);
    expect(bSeen).toEqual(["b1"]);

    // B's stream stops at B's own head, even with A's newer lines in the shared ledger.
    await store(A, item("a3"));
    const bPage = await events(b.token, 0);
    expect(bPage.events.map((e) => e.item.external_key)).toEqual(["b1"]);
    const bHead = (await env.DB.prepare("SELECT MAX(id) AS id FROM ledger WHERE user_id = ?").bind(B.userId).first<{ id: number }>())!.id;
    expect(bPage.head).toBe(bHead);
    // A cursor past B's head (such as one of A's ids) is refused rather than read as "nothing new".
    const aHead = (await events(a.token, 0)).head;
    expect((await terminal(`/cli/v1/events?after=${aHead}`, { token: b.token })).status).toBe(400);
    // B cannot acknowledge beyond B's own stream either.
    expect((await post("/cli/v1/ack", { consumer: "main", through: aHead }, { token: b.token })).status).toBe(400);

    // A bearer token opens nothing behind Access.
    expect((await SELF.fetch(`${ORIGIN}/api/items`, { headers: { authorization: `Bearer ${a.token}` } })).status).toBe(403);
    expect((await SELF.fetch(`${ORIGIN}/api/cli`, { headers: { authorization: `Bearer ${a.token}` } })).status).toBe(403);
  });

  it("refuses a missing, malformed or unknown token", async () => {
    expect((await terminal("/cli/v1/events?after=0")).status).toBe(401);
    expect((await terminal("/cli/v1/events?after=0", { token: "nope" })).status).toBe(401);
    const unknown = await terminal("/cli/v1/events?after=0", { token: `ot_${"A".repeat(43)}` });
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toMatchObject({ error: "invalid_token" });
    expect(unknown.headers.get("www-authenticate")).toContain('Bearer realm="onetray", error="invalid_token"');
  });

  it("never takes a refresh token as a bearer token", async () => {
    const a = await signIn(A);
    expect((await terminal("/cli/v1/whoami", { token: a.refresh })).status).toBe(401);
  });
});

describe("refresh", () => {
  it("an access token expires after its hour and answers 401 invalid_token", async () => {
    const a = await signIn(A);
    expect((await terminal("/cli/v1/whoami", { token: a.token })).status).toBe(200);
    await env.DB.prepare("UPDATE api_token_hashes SET expires_at = '2000-01-01T00:00:00.000Z' WHERE kind = 'access'").run();
    const expired = await terminal("/cli/v1/events?after=0", { token: a.token });
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual({ error: "invalid_token", error_description: "the access token expired; refresh it" });
  });

  it("rotates: each refresh returns a new pair, and the old refresh token is consumed", async () => {
    const a = await signIn(A, "laptop");
    const first = await refresh(a.refresh);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "read", token_id: a.tokenId, user: { id: "owner" } });
    const access2 = String(first.body.access_token);
    const refresh2 = String(first.body.refresh_token);
    expect(access2).not.toBe(a.token);
    expect(refresh2).not.toBe(a.refresh);
    expect((await terminal("/cli/v1/whoami", { token: access2 })).status).toBe(200);

    await env.DB.prepare("UPDATE api_token_hashes SET expires_at = '2000-01-01T00:00:00.000Z' WHERE kind = 'refresh' AND used_at IS NOT NULL").run();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM api_token_hashes WHERE expires_at <= '2000-01-01T00:00:00.000Z'").first<{ n: number }>())!.n).toBe(1);
    const second = await refresh(refresh2);
    expect(second.status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM api_token_hashes WHERE expires_at <= '2000-01-01T00:00:00.000Z'").first<{ n: number }>())!.n).toBe(0);
    expect((await terminal("/cli/v1/whoami", { token: String(second.body.access_token) })).status).toBe(200);

    // Still one sign-in on Accounts, its unused expiry renewed.
    const listed = (await (await browser(A.email, "/api/cli")).json()) as { tokens: Array<{ id: string; refresh_expires_at: string }> };
    expect(listed.tokens.map((t) => t.id)).toEqual([a.tokenId]);
    expect(Date.parse(listed.tokens[0]!.refresh_expires_at)).toBeGreaterThan(Date.now() + 29 * 24 * 3600 * 1000);
  });

  it("a consumed refresh token used again revokes the whole sign-in", async () => {
    const a = await signIn(A);
    const other = await signIn(A, "other terminal");
    const next = await refresh(a.refresh);
    expect(next.status).toBe(200);

    const replay = await refresh(a.refresh);
    expect(replay.status).toBe(400);
    expect(replay.body).toMatchObject({ error: "invalid_grant" });
    expect(String(replay.body.error_description)).toContain("already used");

    // Every token of that sign-in is dead, including the pair the first refresh issued.
    expect((await terminal("/cli/v1/whoami", { token: String(next.body.access_token) })).status).toBe(401);
    expect((await terminal("/cli/v1/whoami", { token: a.token })).status).toBe(401);
    expect((await refresh(String(next.body.refresh_token))).body).toMatchObject({ error: "invalid_grant" });
    const row = await env.DB.prepare("SELECT revoked_at FROM api_tokens WHERE id = ?").bind(a.tokenId).first<{ revoked_at: string | null }>();
    expect(row!.revoked_at).toBeTruthy();
    // Another sign-in of the same user is untouched.
    expect((await terminal("/cli/v1/whoami", { token: other.token })).status).toBe(200);
    expect((await refresh(other.refresh)).status).toBe(200);
  });

  it("two refreshes racing with one refresh token issue at most one pair, and revoke the sign-in", async () => {
    const a = await signIn(A);
    const results = await Promise.all([refresh(a.refresh), refresh(a.refresh)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const winner = results.find((r) => r.status === 200)!;
    expect((await terminal("/cli/v1/whoami", { token: String(winner.body.access_token) })).status).toBe(401);
    const row = await env.DB.prepare("SELECT revoked_at FROM api_tokens WHERE id = ?").bind(a.tokenId).first<{ revoked_at: string | null }>();
    expect(row!.revoked_at).toBeTruthy();
  });

  it("does not call a refresh hash that disappears before consumption a replay", async () => {
    const a = await signIn(A);
    await env.DB.prepare("DROP TRIGGER IF EXISTS test_disappear_refresh").run();
    await env.DB
      .prepare(
        `CREATE TRIGGER test_disappear_refresh BEFORE UPDATE OF used_at ON api_token_hashes
         WHEN OLD.kind = 'refresh' AND OLD.used_at IS NULL
         BEGIN DELETE FROM api_token_hashes WHERE hash = OLD.hash; END`,
      )
      .run();
    try {
      const result = await refresh(a.refresh);
      expect(result.status).toBe(400);
      expect(result.body).toEqual({ error: "invalid_grant", error_description: "the refresh token is unknown, expired or revoked; sign in again" });
      expect((await env.DB.prepare("SELECT revoked_at FROM api_tokens WHERE id = ?").bind(a.tokenId).first<{ revoked_at: string | null }>())!.revoked_at).toBeNull();
      expect((await terminal("/cli/v1/whoami", { token: a.token })).status).toBe(200);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS test_disappear_refresh").run();
    }
  });

  it("refuses an unknown, expired or wrong-kind refresh token, and an unsupported grant", async () => {
    const a = await signIn(A);
    expect((await refresh(`otr_${"A".repeat(43)}`)).body).toMatchObject({ error: "invalid_grant" });
    expect((await refresh(a.token)).body).toMatchObject({ error: "invalid_grant" }); // an access token is not a refresh token
    expect((await refresh(a.refresh, "password")).body).toEqual({ error: "unsupported_grant_type" });
    const missing = await post("/cli/v1/token", { grant_type: "refresh_token" });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: "invalid_request" });

    // Unused past its lifetime: refused, and not mistaken for a replay.
    await env.DB.prepare("UPDATE api_token_hashes SET expires_at = '2000-01-01T00:00:00.000Z' WHERE kind = 'refresh'").run();
    expect((await refresh(a.refresh)).body).toMatchObject({ error: "invalid_grant" });
    const row = await env.DB.prepare("SELECT revoked_at FROM api_tokens WHERE id = ?").bind(a.tokenId).first<{ revoked_at: string | null }>();
    expect(row!.revoked_at).toBeNull();
  });

  it("revoke and logout end the sign-in's refresh tokens too", async () => {
    const one = await signIn(A, "one");
    const two = await signIn(A, "two");
    expect((await post("/cli/v1/logout", {}, { token: one.token })).status).toBe(200);
    expect((await refresh(one.refresh)).body).toMatchObject({ error: "invalid_grant" });

    const revoked = await browser(A.email, `/api/cli/tokens/${two.tokenId}/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(revoked.status).toBe(200);
    expect((await refresh(two.refresh)).body).toMatchObject({ error: "invalid_grant" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM api_token_hashes").first<{ n: number }>())!.n).toBe(0);
  });

  it("a removed user's refresh token is refused", async () => {
    const b = await signIn(B);
    await env.DB.batch([
      ...["api_token_hashes", "api_tokens", "accounts"].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(B.userId)),
      env.DB.prepare("DELETE FROM users WHERE id = ?").bind(B.userId),
    ]);
    expect((await refresh(b.refresh)).body).toMatchObject({ error: "invalid_grant" });
  });
});

describe("revocation", () => {
  it("Revoke on Accounts refuses the token from its next request; another user cannot revoke it", async () => {
    const a = await signIn(A, "laptop");
    const listed = (await (await browser(A.email, "/api/cli")).json()) as { tokens: Array<{ id: string; label: string; last_used_at: string | null }> };
    expect(listed.tokens).toEqual([expect.objectContaining({ id: a.tokenId, label: "laptop" })]);
    expect((await (await browser(B.email, "/api/cli")).json()) as object).toEqual({ tokens: [], consumers: [] });

    const asB = await browser(B.email, `/api/cli/tokens/${a.tokenId}/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(asB.status).toBe(404);
    expect((await terminal("/cli/v1/whoami", { token: a.token })).status).toBe(200);

    const revoked = await browser(A.email, `/api/cli/tokens/${a.tokenId}/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(revoked.status).toBe(200);
    expect((await terminal("/cli/v1/whoami", { token: a.token })).status).toBe(401);
    expect((await terminal("/cli/v1/events?after=0", { token: a.token })).status).toBe(401);
    expect(((await (await browser(A.email, "/api/cli")).json()) as { tokens: unknown[] }).tokens).toEqual([]);
  });

  it("logout revokes the terminal's own token only", async () => {
    const one = await signIn(A, "one");
    const two = await signIn(A, "two");
    expect((await post("/cli/v1/logout", {}, { token: one.token })).status).toBe(200);
    expect((await terminal("/cli/v1/whoami", { token: one.token })).status).toBe(401);
    expect((await terminal("/cli/v1/whoami", { token: two.token })).status).toBe(200);
  });

  it("a removed user's tokens are refused", async () => {
    const b = await signIn(B);
    await env.DB.batch([
      ...["ledger", "items", "api_token_hashes", "api_tokens", "consumers", "accounts"].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(B.userId)),
      env.DB.prepare("DELETE FROM users WHERE id = ?").bind(B.userId),
    ]);
    expect((await terminal("/cli/v1/whoami", { token: b.token })).status).toBe(401);
  });

  it("records use at most once a minute", async () => {
    const a = await signIn(A);
    await terminal("/cli/v1/whoami", { token: a.token });
    const first = await env.DB.prepare("SELECT last_used_at FROM api_tokens").first<{ last_used_at: string }>();
    expect(first!.last_used_at).toBeTruthy();
    await terminal("/cli/v1/whoami", { token: a.token });
    expect(await env.DB.prepare("SELECT last_used_at FROM api_tokens").first()).toEqual(first);
  });
});

describe("the event stream", () => {
  it("delivers each arrival, upgrade and source reopen once, in ledger order, and nothing a mute skipped or a verb did", async () => {
    const a = await signIn(A);
    const start = (await events(a.token, 0)).head;
    await store(A, item("one"), item("two"));
    await markDone(env.DB, A.userId, await idOf(A, "one")); // a verb: never streamed
    await mute(env.DB, A.userId, await idOf(A, "two"), "thread"); // a verb: never streamed
    await store(A, item("muted", { threadKey: "basecamp:1:5:two" })); // arrives skipped: never streamed
    await store(A, item("one", { kind: "mention", kindLabel: "mentioned you" })); // upgraded: streamed
    await store(A, item("muted", { kind: "mention", kindLabel: "mentioned you", threadKey: "basecamp:1:5:two" })); // upgraded under a mute: not streamed
    await store(A, item("three"));
    // An item cleared as imported history and listed again by a sync comes back: `reopened` via source.
    await env.DB.batch([
      env.DB.prepare("INSERT INTO ledger (user_id, item_id, event, via, reason, at) VALUES (?, ?, 'dismissed', 'clear-history', 'cleared', '2026-12-10T11:00:00.000Z')").bind(A.userId, await idOf(A, "three")),
      env.DB.prepare("UPDATE items SET state = 'processed', outcome = 'dismissed' WHERE id = ?").bind(await idOf(A, "three")),
    ]);
    await store(A, item("three"));

    const expected = ["received:one", "received:two", "upgraded:one", "received:three", "reopened/source:three"];
    const whole = await drain(a.token, start, 50);
    expect(whole.seen.map(label)).toEqual(expected);
    const seqs = whole.seen.map((e) => e.seq);
    expect([...seqs].sort((x, y) => x - y)).toEqual(seqs);
    expect(whole.seen[2]!.item).toMatchObject({ kind: "mention", state: "processed", text: "text of one" });

    // Page by page, two at a time: the same events, none lost, none twice.
    const paged = await drain(a.token, start, 2);
    expect(paged.seen.map(label)).toEqual(expected);
    expect(paged.cursor).toBe(whole.cursor);

    // Replay from any cursor gives exactly the rest.
    for (let i = 0; i < seqs.length; i++) {
      expect((await drain(a.token, seqs[i]!, 1)).seen.map(label)).toEqual(expected.slice(i + 1));
    }

    // At the head: nothing; a later arrival appears once, and only after the cursor.
    expect((await events(a.token, whole.cursor)).events).toEqual([]);
    await store(A, item("four"));
    const later = await drain(a.token, whole.cursor, 50);
    expect(later.seen.map(label)).toEqual(["received:four"]);
    expect((await events(a.token, later.cursor)).events).toEqual([]);
  });

  it("moves the cursor past lines it does not stream, so an idle read starts at the head", async () => {
    const a = await signIn(A);
    await store(A, item("one"));
    const first = await events(a.token, 0);
    expect(first.events.map((e) => e.item.external_key)).toEqual(["one"]);
    await markDone(env.DB, A.userId, await idOf(A, "one"));
    const idle = await events(a.token, first.next);
    expect(idle.events).toEqual([]);
    expect(idle.next).toBe(idle.head);
    expect(idle.next).toBeGreaterThan(first.next);
  });

  it("answers 410 for a cursor before what the stream keeps, and serves from there on", async () => {
    const a = await signIn(A);
    await store(A, item("old"), item("kept"));
    const all = await events(a.token, 0);
    const trimmedThrough = all.events[0]!.seq;
    await env.DB.prepare("INSERT INTO settings (user_id, key, value, updated_at) VALUES (?, ?, ?, '2026-12-10T00:00:00.000Z')").bind(A.userId, TRIMMED_THROUGH_KEY, String(trimmedThrough)).run();

    const gone = await terminal("/cli/v1/events?after=0", { token: a.token });
    expect(gone.status).toBe(410);
    expect(await gone.json()).toMatchObject({ kept_after: trimmedThrough, head: all.head });
    const resumed = await events(a.token, trimmedThrough);
    expect(resumed.events.map((e) => e.item.external_key)).toEqual(["kept"]);
    expect(resumed.kept_after).toBe(trimmedThrough);
  });

  it("validates its cursor and page size", async () => {
    const a = await signIn(A);
    for (const q of ["", "?after=", "?after=-1", "?after=x", "?after=0&limit=0", "?after=0&limit=201", "?after=1.5"]) {
      expect((await terminal(`/cli/v1/events${q}`, { token: a.token })).status, q).toBe(400);
    }
    expect((await terminal("/cli/v1/events/extra?after=0", { token: a.token })).status).toBe(404);
    expect((await terminal("/cli/v2/events?after=0", { token: a.token })).status).toBe(404);
  });
});

describe("acknowledgements", () => {
  it("record how far each consumer delivered, only forward, and show what waits", async () => {
    const a = await signIn(A);
    await store(A, item("one"), item("two"));
    const page = await events(a.token, 0);
    const [one] = page.events;

    const acked = await post("/cli/v1/ack", { consumer: "main-home", through: one!.seq }, { token: a.token });
    expect(acked.status).toBe(200);
    expect(await acked.json()).toMatchObject({ ok: true, consumer: { name: "main-home", acked_through: one!.seq } });

    // A replay acknowledging an older id keeps the newer cursor.
    await post("/cli/v1/ack", { consumer: "main-home", through: page.head }, { token: a.token });
    const replay = await post("/cli/v1/ack", { consumer: "main-home", through: one!.seq }, { token: a.token });
    expect(await replay.json()).toMatchObject({ consumer: { acked_through: page.head } });

    await post("/cli/v1/ack", { consumer: "laptop", through: one!.seq }, { token: a.token });
    const status = (await (await browser(A.email, "/api/cli")).json()) as { consumers: Array<{ name: string; acked_through: number; waiting: number }> };
    expect(Object.fromEntries(status.consumers.map((c) => [c.name, [c.acked_through, c.waiting]]))).toEqual({ "main-home": [page.head, 0], laptop: [one!.seq, 1] });
    const who = (await (await terminal("/cli/v1/whoami", { token: a.token })).json()) as { consumers: Array<{ name: string }> };
    expect(who.consumers.map((c) => c.name).sort()).toEqual(["laptop", "main-home"]);

    // Another user's token sees and moves only that user's consumers.
    const b = await signIn(B);
    const bWho = (await (await terminal("/cli/v1/whoami", { token: b.token })).json()) as { consumers: unknown[] };
    expect(bWho.consumers).toEqual([]);
  });

  it("keeps at most 20 consumers when new names acknowledge concurrently", async () => {
    const a = await signIn(A);
    for (let i = 0; i < 19; i++) expect((await post("/cli/v1/ack", { consumer: `consumer-${i}`, through: 0 }, { token: a.token })).status).toBe(200);

    const competing = await Promise.all([
      post("/cli/v1/ack", { consumer: "consumer-a", through: 0 }, { token: a.token }),
      post("/cli/v1/ack", { consumer: "consumer-b", through: 0 }, { token: a.token }),
    ]);
    expect(competing.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM consumers WHERE user_id = ?").bind(A.userId).first<{ n: number }>())!.n).toBe(20);
    expect((await post("/cli/v1/ack", { consumer: "consumer-0", through: 0 }, { token: a.token })).status).toBe(200);
    expect((await post("/cli/v1/ack", { consumer: "consumer-extra", through: 0 }, { token: a.token })).status).toBe(409);
  });

  it("refuses a bad consumer, a bad cursor, or a cursor past the head", async () => {
    const a = await signIn(A);
    await store(A, item("one"));
    const head = (await events(a.token, 0)).head;
    for (const body of [{ consumer: "", through: 0 }, { consumer: "bad name", through: 0 }, { consumer: "main", through: -1 }, { consumer: "main", through: "1" }, { consumer: "main", through: head + 1 }]) {
      expect((await post("/cli/v1/ack", body, { token: a.token })).status, JSON.stringify(body)).toBe(400);
    }
    expect((await terminal("/cli/v1/ack", { method: "POST", token: a.token, body: "consumer=main", headers: { "content-type": "text/plain" } })).status).toBe(415);
  });
});

describe("request bodies", () => {
  it("rejects oversized JSON before any CLI action parses it", async () => {
    const a = await signIn(A);
    const body = JSON.stringify({ label: "x".repeat(2048) });
    for (const [path, token] of [
      ["/cli/v1/device", undefined],
      ["/cli/v1/device/token", undefined],
      ["/cli/v1/token", undefined],
      ["/cli/v1/ack", a.token],
    ] as const) {
      const response = await terminal(path, { method: "POST", body, token });
      expect(response.status, path).toBe(413);
      expect(await response.json(), path).toEqual({ error: "body must be at most 1024 bytes" });
    }
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM device_codes").first<{ n: number }>())!.n).toBe(0);
  });
});

describe("rate limits", () => {
  it("limits starting device logins per client address", async () => {
    for (let i = 0; i < 10; i++) expect((await post("/cli/v1/device", { label: `try ${i}` })).status).toBe(200);
    const limited = await post("/cli/v1/device", { label: "one more" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect((await post("/cli/v1/device", { label: "elsewhere" }, { from: `${ip}-other` })).status).toBe(200);
  });

  it("limits every /cli request per client address before checking its token", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 121; i++) statuses.push((await terminal("/cli/v1/events?after=0", { token: `ot_${"B".repeat(43)}` })).status);
    expect(statuses.slice(0, 120).every((s) => s === 401)).toBe(true);
    expect(statuses[120]).toBe(429);
  });
});
