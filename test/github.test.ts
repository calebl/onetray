/**
 * The GitHub source end to end, inside workerd: the GitHub app entered on Accounts, sign-in (exact scopes, a
 * verified email that is the Access email, the pinned user id), the poller's reads through the shared
 * AccountPoller (GitHub's poll interval, 304s, the hourly identity check, a refused token), clearing history, and
 * the routes widened for a second source. GitHub and Access's signing keys are fakes; nothing reaches the network.
 */
import { runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollerStub, type AccountPoller } from "../src/account";
import { FakeGithub, GH_USER, thread, threads } from "./fake-github";
import { resetDb } from "./reset";

const ORIGIN = "https://onetray.app";
const ACCOUNT_ID = `owner~github-${GH_USER.id}`;
const CLIENT_ID = "Ov23liTestClientId01";
const CLIENT_SECRET = "0123456789abcdef0123456789abcdef01234567";

let gh: FakeGithub;
let keys: CryptoKeyPair;
let jwk: JsonWebKey & { kid: string };

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function jwt(): Promise<string> {
  const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const head = enc({ alg: "RS256", kid: jwk.kid, typ: "JWT" });
  const body = enc({ iss: "https://team.example.com", aud: ["test-aud"], email: "owner@example.com", exp: Math.floor(Date.now() / 1000) + 600 });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", await jwt());
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return SELF.fetch(`${ORIGIN}${path}`, { ...init, headers, redirect: "manual" });
}

const post = (path: string, body: unknown = {}) => call(path, { method: "POST", body: JSON.stringify(body) });
const stub = () => pollerStub(env, ACCOUNT_ID);

async function setUp(): Promise<void> {
  const settings = (await (await call("/api/settings")).json()) as { github: { configured: boolean } };
  if (!settings.github.configured) expect((await post("/api/settings/github", { client_id: CLIENT_ID, client_secret: CLIENT_SECRET })).status).toBe(200);
}

/** Start a GitHub sign-in and return the callback's answer. */
async function callback(): Promise<Response> {
  await setUp();
  const start = await call("/oauth/github/start");
  expect(start.status).toBe(302);
  const to = new URL(start.headers.get("location")!);
  return call(`/oauth/github/callback?code=abc&state=${to.searchParams.get("state")}`);
}

async function signIn(): Promise<void> {
  const back = await callback();
  if (back.status !== 302) throw new Error(`sign-in answered ${back.status}: ${await back.text()}`);
  expect(back.headers.get("location")).toBe(`https://onetray.app/accounts?connected=${ACCOUNT_ID}`);
}

/** Let the next alarm read GitHub now, as if its poll interval had passed. */
async function intervalPassed(): Promise<void> {
  await runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.put("github:poll", { notBefore: 0 }));
}

async function alarmAt(): Promise<number | null> {
  return runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.getAlarm());
}

const accountRow = () => env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(ACCOUNT_ID).first<Record<string, any>>();
const itemCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first<{ n: number }>())!.n;

beforeEach(async () => {
  await resetDb();
  gh = new FakeGithub();
  keys = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  jwk = { ...((await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey), kid: crypto.randomUUID() };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host === "team.example.com") return Response.json({ keys: [jwk] });
    return gh.fetch(input, init);
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.deleteAll());
});

describe("GitHub sign-in", () => {
  it("asks for exactly notifications and user:email, pins the GitHub user, and keeps no token in D1", async () => {
    await setUp();
    const start = await call("/oauth/github/start");
    const to = new URL(start.headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(to.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(to.searchParams.get("redirect_uri")).toBe("https://onetray.app/oauth/github/callback");
    expect(to.searchParams.get("scope")).toBe("notifications user:email");
    const back = await call(`/oauth/github/callback?code=abc&state=${to.searchParams.get("state")}`);
    expect(back.status).toBe(302);
    expect(gh.tokenCalls[0]!.get("client_secret")).toBe(CLIENT_SECRET);
    expect(gh.tokenCalls[0]!.get("redirect_uri")).toBe("https://onetray.app/oauth/github/callback");
    expect(await accountRow()).toMatchObject({ source: "github", identity_id: String(GH_USER.id), label: "octo-owner", identity_email: "owner@example.com", status: "ok" });
    expect(JSON.stringify(await env.DB.prepare("SELECT * FROM accounts").all())).not.toContain("gho_");
    const sealed = await runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.get<string>("grant"));
    expect(sealed).toMatch(/^v1\./);
    expect(sealed).not.toContain("gho_");
  });

  it("refuses a GitHub account without a verified email that is the Access email", async () => {
    gh.emails = [
      { email: "owner@example.com", verified: false, primary: true },
      { email: "someone@example.com", verified: true },
    ];
    const back = await callback();
    expect(back.status).toBe(403);
    expect(await back.text()).toContain("owner@example.com is a verified email");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first())!.n).toBe(0);
  });

  it("refuses a grant with other scopes than notifications and user:email", async () => {
    for (const scope of ["notifications", "notifications,user:email,repo"]) {
      gh.scope = scope;
      const back = await callback();
      expect(back.status).toBe(403);
      expect(await back.text()).toContain("onetray needs exactly notifications and user:email");
    }
    expect(gh.calls.some((c) => c.includes("/user"))).toBe(false);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first())!.n).toBe(0);
  });

  it("reports a refused code exchange and stores nothing", async () => {
    gh.tokenError = "bad_verification_code";
    const back = await callback();
    expect(back.status).toBe(502);
    expect(await back.text()).toContain("bad_verification_code");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first())!.n).toBe(0);
  });

  it("needs the GitHub app entered on Accounts first, and keeps its secret sealed", async () => {
    const res = await call("/oauth/github/start");
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("GitHub sign-in is not set up yet");
    await setUp();
    const settings = await (await call("/api/settings")).text();
    expect(JSON.parse(settings).github).toEqual({ configured: true, client_id: CLIENT_ID, updated_at: expect.any(String) });
    expect(settings).not.toContain(CLIENT_SECRET);
    const row = await env.DB.prepare("SELECT value, sealed FROM settings WHERE key = 'github.client_secret'").first<{ value: string; sealed: number }>();
    expect(row).toMatchObject({ sealed: 1, value: expect.stringMatching(/^v1\./) });
    const again = await post("/api/settings/github", { client_id: "Ov23liAnotherClient", client_secret: CLIENT_SECRET });
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toContain("the GitHub app is already saved");
    expect(((await (await call("/api/doctor")).json()) as { config: Record<string, unknown> }).config).toMatchObject({ github_app: true, basecamp_app: false });
  });
});

describe("the GitHub poller", () => {
  it("reads unread notifications into the tray and only ever GETs from GitHub", async () => {
    gh.threads = [thread(1, { reason: "review_requested", title: "Add caching", at: "2026-12-16T10:00:00Z" }), thread(2, { reason: "mention", type: "Issue", number: 9, at: "2026-12-16T10:05:00Z" })];
    await signIn();
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    const data = (await (await call("/api/items?view=open")).json()) as { items: Array<Record<string, any>> };
    expect(data.items.map((i) => [i.source, i.kind, i.kind_label, i.title, i.url, i.container_name, i.text_is_excerpt])).toEqual([
      ["github", "review", "requested your review", "Add caching", "https://github.com/acme/widgets/pull/1", "acme/widgets", 1],
      ["github", "mention", "mentioned you", "Change 2", "https://github.com/acme/widgets/issues/9", "acme/widgets", 1],
    ]);
    expect((await accountRow())!.status).toBe("ok");
    const githubCalls = gh.calls.filter((c) => !c.startsWith("POST github.com/login/oauth/access_token"));
    expect(githubCalls.length).toBeGreaterThan(0);
    expect(githubCalls.every((c) => c.startsWith("GET api.github.com/"))).toBe(true);
  });

  it("waits GitHub's X-Poll-Interval (at least 30 seconds) between reads, even when woken", async () => {
    gh.threads = [thread(1)];
    gh.pollInterval = 120;
    await signIn();
    const before = Date.now();
    await runDurableObjectAlarm(stub());
    expect((await alarmAt())! - before).toBeGreaterThanOrEqual(119_000);
    gh.calls = [];
    expect(((await (await post(`/api/accounts/${ACCOUNT_ID}/read`)).json()) as { ok: boolean }).ok).toBe(true);
    expect((await alarmAt())! - Date.now()).toBeLessThan(10_000); // the wake moved the alarm ...
    await runDurableObjectAlarm(stub());
    expect(gh.calls).toEqual([]); // ... but the read made no request
    expect((await alarmAt())! - before).toBeGreaterThanOrEqual(119_000);

    gh.pollInterval = 5; // never faster than the 30-second floor
    await intervalPassed();
    const second = Date.now();
    await runDurableObjectAlarm(stub());
    expect((await alarmAt())! - second).toBeGreaterThanOrEqual(29_000);
  });

  it("sends both conditional validators and adds nothing when GitHub answers 304", async () => {
    gh.threads = [thread(1)];
    await signIn();
    await runDurableObjectAlarm(stub());
    await intervalPassed();
    await runDurableObjectAlarm(stub());
    expect(gh.conditional).toEqual(["", gh.lastModified]);
    expect(gh.conditionalEtags).toEqual(["", gh.etag]);
    expect(await itemCount()).toBe(1);
    expect((await accountRow())!.status).toBe("ok");
  });

  it("a thread read on GitHub that gets new activity arrives as a new item", async () => {
    gh.threads = [thread(4, { at: "2026-12-16T10:00:00Z" })];
    await signIn();
    await runDurableObjectAlarm(stub());
    const [only] = ((await (await call("/api/items")).json()) as { items: Array<{ id: number }> }).items;
    await post(`/api/items/${only!.id}/done`, {});
    gh.threads = [];
    await intervalPassed();
    await runDurableObjectAlarm(stub());
    gh.threads = [thread(4, { at: "2026-12-16T12:00:00Z", reason: "comment" })];
    await intervalPassed();
    await runDurableObjectAlarm(stub());
    const open = ((await (await call("/api/items")).json()) as { items: Array<{ external_key: string; thread_key: string }> }).items;
    expect(open.map((i) => [i.external_key, i.thread_key])).toEqual([["thread:4:2026-12-16T12:00:00Z", `github:octo-owner:acme/widgets:4`]]);
    expect(await itemCount()).toBe(2);
  });

  it("deduplicates replayed cursor-second items without losing a lower-id thread", async () => {
    const at = "2026-12-16T10:00:00Z";
    gh.threads = [thread(1000, { at })];
    await signIn();
    await runDurableObjectAlarm(stub());
    gh.threads = [thread(10, { at }), thread(1000, { at })];
    await intervalPassed();
    await runDurableObjectAlarm(stub());
    const rows = await env.DB.prepare("SELECT external_key FROM items ORDER BY external_key").all<{ external_key: string }>();
    expect(rows.results.map((row) => row.external_key)).toEqual([`thread:1000:${at}`, `thread:10:${at}`]);
  });

  it("imports every unread thread in a later 130-thread burst", async () => {
    gh.threads = [thread(1, { at: "2026-12-16T10:00:00Z" })];
    await signIn();
    await runDurableObjectAlarm(stub());
    gh.threads = [...threads(130, "2026-12-16T14:00:00Z", 1000), thread(1, { at: "2026-12-16T10:00:00Z" })];
    await intervalPassed();
    await runDurableObjectAlarm(stub());
    expect(await itemCount()).toBe(131);
    const burst = await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE created_at > ?").bind("2026-12-16T10:00:00Z").first<{ n: number }>();
    expect(burst!.n).toBe(130);
  });

  it("caps the first sync at the newest 100 with a handoff to GitHub", async () => {
    gh.threads = threads(120);
    await signIn();
    await runDurableObjectAlarm(stub());
    expect(await itemCount()).toBe(101);
    const handoff = await env.DB.prepare("SELECT title, url FROM items WHERE kind = 'overflow'").first();
    expect(handoff).toEqual({ title: "More unread on GitHub", url: "https://github.com/notifications" });
  });

  it("halts when the token now belongs to another GitHub user", async () => {
    gh.threads = [thread(1)];
    await signIn();
    await runDurableObjectAlarm(stub());
    gh.user = { id: 999, login: "someone-else" };
    gh.threads = [thread(2, { at: "2026-12-16T11:00:00Z" })];
    await runInDurableObject(stub(), async (_o: AccountPoller, state) => {
      const meta = await state.storage.get<any>("meta");
      meta.checkedAt = 0;
      await state.storage.put("meta", meta);
      await state.storage.put("github:poll", { notBefore: 0 });
    });
    await runDurableObjectAlarm(stub());
    const acct = await accountRow();
    expect(acct!.status).toBe("reauth");
    expect(acct!.status_detail).toContain("someone-else");
    expect(await itemCount()).toBe(1);
    expect(await runDurableObjectAlarm(stub())).toBe(false);
    // Signing in again as the owner's GitHub user resumes.
    gh.user = { ...GH_USER };
    await signIn();
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect((await accountRow())!.status).toBe("ok");
  });

  it("halts for sign-in again when GitHub refuses the token", async () => {
    await signIn();
    gh.fail.add("/notifications");
    gh.failStatus = 401;
    await runDurableObjectAlarm(stub());
    expect(await accountRow()).toMatchObject({ status: "reauth", status_detail: "GitHub refused the sign-in (401); sign in again" });
  });

  it("waits for GitHub's rate limit to reset without halting", async () => {
    await signIn();
    gh.fail.add("/notifications");
    gh.failStatus = 403;
    gh.failHeaders = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 600) };
    const before = Date.now();
    await runDurableObjectAlarm(stub());
    expect(await accountRow()).toMatchObject({ status: "error", status_detail: "rate limited by GitHub" });
    expect((await alarmAt())! - before).toBeGreaterThan(590_000);
  });

  it("clears imported history and lists what is unread now on the next read", async () => {
    gh.threads = [thread(1), thread(2, { at: "2026-12-16T09:00:00Z" })];
    await signIn();
    await runDurableObjectAlarm(stub());
    gh.threads = [thread(1)];
    const cleared = await post(`/api/accounts/${ACCOUNT_ID}/clear-imported-history`);
    expect(await cleared.json()).toEqual({ ok: true, cleared: 2 });
    const ledger = await env.DB.prepare("SELECT DISTINCT reason FROM ledger WHERE event = 'dismissed'").all();
    expect(ledger.results).toEqual([{ reason: "cleared imported GitHub history" }]);
    await intervalPassed();
    await runDurableObjectAlarm(stub());
    const open = ((await (await call("/api/items")).json()) as { items: Array<{ external_key: string }> }).items;
    expect(open.map((i) => i.external_key)).toEqual(["thread:1:2026-12-16T10:00:00Z"]);
  });
});

describe("routes shared with Basecamp", () => {
  it("offers no wake webhooks or hook secret for GitHub", async () => {
    await signIn();
    const res = await post(`/api/accounts/${ACCOUNT_ID}/webhooks`);
    expect(res.status).toBe(409);
    const row = await env.DB.prepare("SELECT hook_path FROM accounts WHERE id = ?").bind(ACCOUNT_ID).first<{ hook_path: string | null }>();
    expect(row!.hook_path).toBeNull();
    expect((await SELF.fetch(`${ORIGIN}/hooks/basecamp/${ACCOUNT_ID}/anything`, { method: "POST" })).status).toBe(404);
    expect((await SELF.fetch(`${ORIGIN}/hooks/github/${ACCOUNT_ID}/anything`, { method: "POST" })).status).toBe(404);
  });

  it("refuses an unknown source's sign-in and settings routes", async () => {
    expect((await call("/oauth/gitlab/start")).status).toBe(404);
    expect((await call("/oauth/github/start/extra")).status).toBe(404);
    expect((await post("/api/settings/gitlab", { client_id: CLIENT_ID, client_secret: CLIENT_SECRET })).status).toBe(404);
  });

  it("disconnecting forgets the GitHub grant and keeps the items", async () => {
    gh.threads = [thread(1)];
    await signIn();
    await runDurableObjectAlarm(stub());
    expect((await post(`/api/accounts/${ACCOUNT_ID}/disconnect`)).status).toBe(200);
    expect((await accountRow())!.status).toBe("disconnected");
    expect(await runInDurableObject(stub(), (_o: AccountPoller, state) => state.storage.get("grant"))).toBeUndefined();
    expect(await itemCount()).toBe(1);
  });
});
