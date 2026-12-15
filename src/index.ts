/**
 * The onetray Worker: the tray API, Basecamp sign-in, webhook wake-ups, command-line sign-ins and the cron sweep.
 * The screen is static assets; only /api/*, /oauth/*, /device, /hooks/* and /cli/* run here.
 * /api/*, /oauth/* and /device answer only a user (a verified Cloudflare Access identity whose email has a
 * `users` row), and every read and write they make is that user's own.
 * /hooks/* sits outside Access and is checked here by its random path segment, and only ever wakes a poller.
 * /cli/* sits outside Access and is checked here by bearer token (src/cli.ts); a token reads only its user's stream.
 */
import { MAX_SEATS, pollerStub } from "./account";
import { viewer, type Viewer } from "./access";
import { BasecampApi, BasecampError } from "./basecamp/api";
import { authorizeUrl, exchangeCode, redirectUri } from "./basecamp/oauth";
import type { Seat } from "./basecamp/reader";
import { cli, device } from "./cli";
import {
  accountId,
  counts,
  defer,
  deleteAccount,
  drop,
  getAccount,
  getAccountAnyUser,
  getItem,
  itemLedger,
  listAccounts,
  listAccountsAllUsers,
  listItems,
  markDisconnected,
  markDone,
  mute,
  newOAuthState,
  reopenDueAllUsers,
  restoreAccount,
  takeOAuthState,
  undo,
  VerbError,
  type MuteScope,
  type View,
} from "./db";
import type { Env } from "./env";
import { agentEmails, basecampApp, publicSettings, saveAgentEmails, saveBasecampApp, SettingsError } from "./settings";
import { listConsumers } from "./stream";
import { listTokens, revokeToken } from "./tokens";
import { json, randomToken, sameSecret } from "./util";

export { AccountPoller } from "./account";

const VIEWS: View[] = ["open", "deferred", "processed"];
const OAUTH_CALLBACK_BUDGET = MAX_SEATS + 3;
const SCOPES: MuteScope[] = ["thread", "sender", "container"];

function page(title: string, body: string, status = 200): Response {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>` +
      `<body style="font:16px system-ui;max-width:36rem;margin:3rem auto;padding:0 16px"><h1 style="font-size:1.25rem">${esc(title)}</h1><p>${esc(body)}</p><p><a href="/accounts">Back to accounts</a></p>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}

async function hooks(request: Request, env: Env, parts: string[]): Promise<Response> {
  // /hooks/basecamp/<account id>/<random path segment>
  const [source, accountId, secret] = parts;
  if (parts.length !== 3 || request.method !== "POST" || source !== "basecamp" || !accountId || !secret) return new Response("not found", { status: 404 });
  const acct = await getAccountAnyUser(env.DB, accountId); // no viewer here: the account id already names its user
  if (!acct || acct.status === "disconnected" || !acct.hook_path || !sameSecret(secret, acct.hook_path)) {
    return new Response("not found", { status: 404 });
  }
  await pollerStub(env, accountId).wake(); // the payload is never read: Basecamp signs nothing, so a hook only says "look now"
  return new Response(null, { status: 204 });
}

const NOT_SET_UP = ["Basecamp sign-in is not set up yet", "Enter your Basecamp app's client ID and secret on the Accounts page first."] as const;

async function startBasecamp(env: Env, who: Viewer): Promise<Response> {
  const app = env.TOKEN_KEY ? await basecampApp(env, who.userId) : null;
  if (!app) return page(...NOT_SET_UP, 409);
  const state = randomToken();
  await newOAuthState(env.DB, who.userId, "basecamp", state);
  return Response.redirect(authorizeUrl(env, app, state), 302);
}

async function basecampCallback(request: Request, env: Env, who: Viewer): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  if (!state || !(await takeOAuthState(env.DB, who.userId, "basecamp", state))) {
    return page("Sign-in expired", "That sign-in link is stale or was already used. Start again from Accounts.", 400);
  }
  if (url.searchParams.get("error")) return page("Basecamp sign-in was not completed", url.searchParams.get("error")!, 400);
  if (!code) return page("Sign-in expired", "That sign-in callback did not include a code. Start again from Accounts.", 400);
  const app = await basecampApp(env, who.userId);
  if (!app) return page(...NOT_SET_UP, 409);
  let token;
  try {
    token = await exchangeCode(env, app, code);
  } catch (e) {
    return page("Basecamp sign-in failed", (e as Error).message, 502);
  }
  const api = new BasecampApi(token.access_token, env.USER_AGENT, OAUTH_CALLBACK_BUDGET);
  try {
    const auth = await api.authorization();
    const email = auth.identity?.email_address?.trim().toLowerCase() ?? null;
    if (!email || email !== who.email) {
      return page(
        "That is not the owner's Basecamp identity",
        `Sign in to Basecamp as ${who.email} and try again. Nothing from this sign-in was stored.`,
        403,
      );
    }
    if ((await agentEmails(env, who.userId)).includes(email)) {
      return page("That is an agent's seat", `${email} is listed as an agent seat. Nothing from this sign-in was stored.`, 403);
    }
    const bc3 = (auth.accounts ?? []).filter((a) => a.product === "bc3");
    if (bc3.length === 0) return page("No Basecamp account", "That sign-in has no Basecamp (bc3) account to read.", 400);
    if (bc3.length > MAX_SEATS) return page("Too many Basecamp accounts", `This version supports up to ${MAX_SEATS} accounts in one sign-in.`, 400);
    const seats: Seat[] = [];
    for (const a of bc3) {
      const me = await api.profile(a.href);
      seats.push({ accountId: a.id, name: a.name, href: a.href, personId: me.id, personSgid: me.attachable_sgid ?? null });
    }
    const identityId = String(auth.identity.id);
    const id = accountId(who.userId, "basecamp", identityId);
    const identityName = [auth.identity.first_name, auth.identity.last_name].filter(Boolean).join(" ") || null;
    const existing = await getAccount(env.DB, who.userId, id);
    const stub = pollerStub(env, id);
    const attempt = randomToken();
    let accountSaved = false;
    try {
      await stub.stageSignIn({ accountId: id, token, identityId, identityName, identityEmail: email, seats }, attempt);
      accountSaved = true;
      await stub.commitSignIn(attempt, {
        label: seats.map((s) => s.name).join(", "),
        hookPath: randomToken(),
      });
    } catch (e) {
      let ownsAttempt = false;
      try {
        ownsAttempt = await stub.cancelSignIn(attempt);
      } catch {}
      if (!ownsAttempt) throw e;
      if (accountSaved) {
        if (existing) await restoreAccount(env.DB, who.userId, existing);
        else await deleteAccount(env.DB, who.userId, id);
      }
      if (!existing) {
        try {
          await stub.disconnect();
        } catch {}
        await markDisconnected(env.DB, who.userId, id);
      }
      throw e;
    }
    return Response.redirect(`${env.PUBLIC_URL.replace(/\/+$/, "")}/accounts?connected=${encodeURIComponent(id)}`, 302);
  } catch (e) {
    const msg = e instanceof BasecampError ? e.message : (e as Error).message;
    return page("Basecamp sign-in failed", msg, 502);
  }
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    throw new VerbError("body must be JSON");
  }
}

async function api(request: Request, env: Env, parts: string[], who: Viewer): Promise<Response> {
  const { userId } = who;
  const method = request.method;
  const url = new URL(request.url);
  if (method !== "GET") {
    // A cross-site form cannot send JSON without a preflight, and a foreign Origin is refused outright.
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return json({ error: "cross-origin request refused" }, 403);
    if (!(request.headers.get("content-type") ?? "").includes("application/json")) {
      return json({ error: "content-type must be application/json" }, 415);
    }
  }
  const [head, idPart, verb] = parts;

  if (parts.length === 1 && head === "items" && method === "GET") {
    const view = (url.searchParams.get("view") ?? "open") as View;
    if (!VIEWS.includes(view)) return json({ error: "view must be open, deferred or processed" }, 400);
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const limit = Number(url.searchParams.get("limit") ?? "100");
    if (!Number.isInteger(offset) || offset < 0) return json({ error: "offset must be a non-negative integer" }, 400);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return json({ error: "limit must be an integer from 1 to 200" }, 400);
    const [page, n] = await Promise.all([
      listItems(env.DB, userId, { view, source: url.searchParams.get("source"), offset, limit: limit + 1 }),
      counts(env.DB, userId),
    ]);
    return json({ items: page.slice(0, limit), counts: n, offset, limit, has_more: page.length > limit });
  }

  if (head === "items" && idPart && (parts.length === 2 || parts.length === 3)) {
    const id = Number(idPart);
    if (!Number.isInteger(id)) return json({ error: "bad item id" }, 400);
    if (parts.length === 2 && method === "GET") {
      const item = await getItem(env.DB, userId, id);
      return item ? json({ item, ledger: await itemLedger(env.DB, userId, id) }) : json({ error: "no such item" }, 404);
    }
    if (parts.length !== 3 || method !== "POST") return json({ error: "method not allowed" }, 405);
    const b = await body(request);
    if (verb === "done") {
      const via = b.via === undefined ? "tray" : String(b.via);
      if (via !== "tray" && via !== "source") return json({ error: "via must be tray or source" }, 400);
      await markDone(env.DB, userId, id, via);
    } else if (verb === "defer") await defer(env.DB, userId, id, String(b.until ?? ""));
    else if (verb === "drop") await drop(env.DB, userId, id, typeof b.reason === "string" ? b.reason : null);
    else if (verb === "mute") {
      const scope = String(b.scope ?? "") as MuteScope;
      if (!SCOPES.includes(scope)) return json({ error: "scope must be thread, sender or container" }, 400);
      return json({ ok: true, ...(await mute(env.DB, userId, id, scope)) });
    } else if (verb === "undo") await undo(env.DB, userId, id);
    else return json({ error: "unknown verb" }, 404);
    return json({ ok: true });
  }

  if (parts.length === 1 && head === "accounts" && method === "GET") {
    const rows = await listAccounts(env.DB, userId);
    const out = await Promise.all(
      rows.map(async (a) => {
        const { hook_path: _secret, ...pub } = a;
        if (a.status === "disconnected") return { ...pub, poller: null };
        const poller = await pollerStub(env, a.id).status();
        if ((a.status === "ok" || a.status === "error") && !poller.connected && !poller.pendingSignIn) {
          await markDisconnected(env.DB, userId, a.id);
          const reconciled = await getAccount(env.DB, userId, a.id);
          if (!reconciled) return { ...pub, status: "disconnected", status_detail: null, poller };
          const { hook_path: _reconciledSecret, ...reconciledPublic } = reconciled;
          return { ...reconciledPublic, poller };
        }
        return { ...pub, poller };
      }),
    );
    return json({ accounts: out });
  }

  if (parts.length === 3 && head === "accounts" && idPart && method === "POST") {
    const acct = await getAccount(env.DB, userId, idPart);
    if (!acct) return json({ error: "no such account" }, 404);
    const stub = pollerStub(env, acct.id);
    if (verb === "read") return json({ ok: await stub.wake() });
    if (verb === "clear-imported-history") {
      if (acct.source !== "basecamp" || acct.status === "disconnected" || acct.status === "reauth") return json({ error: "account is not polling" }, 409);
      const status = await stub.status();
      if (!status.connected || status.halted) return json({ error: "account is not polling" }, 409);
      return json({ ok: true, cleared: await stub.clearImportedHistory() });
    }
    if (verb === "disconnect") {
      await stub.disconnect();
      await markDisconnected(env.DB, userId, acct.id);
      return json({ ok: true });
    }
    if (verb === "webhooks") {
      if (!acct.hook_path) return json({ error: "account has no hook path" }, 409);
      const payload = `${env.PUBLIC_URL.replace(/\/+$/, "")}/hooks/basecamp/${acct.id}/${acct.hook_path}`;
      return json({ ok: true, ...(await stub.registerWebhooks(payload)) });
    }
    return json({ error: "unknown action" }, 404);
  }

  // In-app setup: the user enters each platform's OAuth app here, never as a Worker secret.
  if (parts.length === 1 && head === "settings" && method === "GET") {
    return json({ ...(await publicSettings(env, userId)), basecamp_redirect_uri: redirectUri(env) });
  }
  if (parts.length === 2 && head === "settings" && idPart === "basecamp" && method === "POST") {
    if (!env.TOKEN_KEY) return json({ error: "TOKEN_KEY is not set on the Worker" }, 503);
    const b = await body(request);
    await saveBasecampApp(env, userId, String(b.client_id ?? ""), String(b.client_secret ?? ""));
    return json({ ok: true, ...(await publicSettings(env, userId)) });
  }
  if (parts.length === 2 && head === "settings" && idPart === "agents" && method === "POST") {
    const b = await body(request);
    return json({ ok: true, agent_emails: await saveAgentEmails(env, userId, who.email, String(b.emails ?? "")) });
  }

  // Command-line sign-ins (Accounts): each live token, each consumer's progress, and Revoke.
  if (parts.length === 1 && head === "cli" && method === "GET") {
    const [tokens, consumers] = await Promise.all([listTokens(env.DB, userId), listConsumers(env.DB, userId)]);
    return json({ tokens, consumers });
  }
  if (parts.length === 4 && head === "cli" && idPart === "tokens" && parts[3] === "revoke" && method === "POST") {
    if (!(await revokeToken(env.DB, userId, verb!))) return json({ error: "no such sign-in" }, 404);
    return json({ ok: true });
  }

  if (parts.length === 1 && head === "doctor" && method === "GET") {
    const accounts = await listAccounts(env.DB, userId);
    const settings = await publicSettings(env, userId);
    return json({
      config: {
        access: !!(env.ACCESS_AUD && env.ACCESS_TEAM_DOMAIN),
        owner_email: !!env.OWNER_EMAIL,
        token_key: !!env.TOKEN_KEY,
        basecamp_app: settings.basecamp.configured,
        agent_emails: settings.agent_emails.length,
      },
      accounts: accounts.map((a) => ({ id: a.id, label: a.label, status: a.status, last_ok_at: a.last_ok_at, detail: a.status_detail })),
      counts: await counts(env.DB, userId),
    });
  }

  return json({ error: "not found" }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    try {
      if (parts[0] === "hooks") return await hooks(request, env, parts.slice(1));
      if (parts[0] === "cli") return await cli(request, env, parts.slice(1));
      if (parts[0] === "api" || parts[0] === "oauth" || (parts[0] === "device" && parts.length === 1)) {
        const who = await viewer(request, env);
        if (!who) return parts[0] === "api" ? json({ error: "forbidden" }, 403) : new Response("forbidden", { status: 403 });
        if (parts[0] === "api") return await api(request, env, parts.slice(1), who);
        if (parts[0] === "device") return await device(request, env, who);
        if (parts.length === 3 && parts[1] === "basecamp" && parts[2] === "start" && request.method === "GET") return await startBasecamp(env, who);
        if (parts.length === 3 && parts[1] === "basecamp" && parts[2] === "callback" && request.method === "GET") return await basecampCallback(request, env, who);
        return new Response("not found", { status: 404 });
      }
      return env.ASSETS.fetch(request);
    } catch (e) {
      if (e instanceof VerbError) return json({ error: e.message }, e.status);
      if (e instanceof SettingsError) return json({ error: e.message }, 400);
      const path = parts[0] === "hooks" ? `/${parts.slice(0, 3).join("/")}/[redacted]` : url.pathname;
      console.log(`${request.method} ${path}: ${(e as Error).message}`);
      return json({ error: "internal error" }, 500);
    }
  },

  /**
   * The repair sweep, over every user: each connected account keeps a live alarm, and deferred items whose
   * date came reopen. It has no viewer, so each account is handled as the user its row belongs to.
   */
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const reopened = await reopenDueAllUsers(env.DB);
    if (reopened) console.log(`cron: ${reopened} deferred item(s) reopened`);
    for (const a of await listAccountsAllUsers(env.DB)) {
      if (a.status === "disconnected") continue;
      try {
        const stub = pollerStub(env, a.id);
        const status = await stub.status();
        if ((a.status === "ok" || a.status === "error") && !status.connected && !status.pendingSignIn) {
          await markDisconnected(env.DB, a.user_id, a.id);
          console.log(`cron: ${a.id}: missing grant reconciled as disconnected`);
        } else if (status.connected && a.status !== "reauth" && (await stub.ensureAlarm())) {
          console.log(`cron: ${a.id}: alarm re-armed`);
        }
      } catch (e) {
        console.log(`cron: ${a.id}: ${(e as Error).message}`);
      }
    }
  },
} satisfies ExportedHandler<Env>;
