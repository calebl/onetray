/**
 * Command-line sign-ins over HTTP.
 *
 * /cli/v1/* sits outside Cloudflare Access (an unattended terminal cannot complete an Access login), so the
 * Worker checks it here: every request is rate limited by client address before any D1 work, the device-login
 * start has a tighter limit of its own, and everything but the device login and the refresh exchange needs a live
 * access token (an hour) as its bearer token. A sign-in acts only for the user who approved it, and only with its
 * scopes; it never reaches settings, accounts, users or other sign-ins, which stay on the website behind Access.
 *
 * /device is the approval page. It sits behind Access like /api, and only the signed-in user can approve a
 * sign-in, always for themselves.
 */
import type { Viewer } from "./access";
import { VerbError } from "./db";
import type { Env } from "./env";
import { ack, listConsumers, readEvents, streamHead } from "./stream";
import {
  cleanLabel,
  decideDevice,
  formatUserCode,
  normalizeUserCode,
  pendingDevice,
  pollDevice,
  refreshSignIn,
  revokeToken,
  startDevice,
  tokenPrincipal,
  type Issued,
  type TokenPrincipal,
} from "./tokens";
import { json } from "./util";

const RETRY_AFTER = { "retry-after": "60" };
const JSON_BODY_MAX = 1024;

function clientAddress(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) throw new VerbError("content-type must be application/json", 415);
  const reader = request.body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > JSON_BODY_MAX) {
      await reader.cancel();
      throw new VerbError(`body must be at most ${JSON_BODY_MAX} bytes`, 413);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    throw new VerbError("body must be JSON");
  }
}

/** RFC 6750 §3.1: a refused bearer token answers 401 `invalid_token`; the description says what to do next. */
function unauthorized(description: string): Response {
  return json({ error: "invalid_token", error_description: description }, 401, {
    "www-authenticate": `Bearer realm="onetray", error="invalid_token", error_description="${description}"`,
  });
}

// RFC 6749 §5.1: a token response is never cached.
const NO_STORE = { pragma: "no-cache" };

function tokenResponse(r: Issued): Response {
  return json(
    {
      access_token: r.accessToken,
      token_type: "Bearer",
      expires_in: r.expiresIn,
      refresh_token: r.refreshToken,
      refresh_token_expires_in: r.refreshExpiresIn,
      scope: r.scopes.join(" "),
      token_id: r.tokenId,
      user: { id: r.userId, email: r.email },
    },
    200,
    NO_STORE,
  );
}

async function bearer(request: Request, env: Env): Promise<TokenPrincipal | "expired" | null> {
  const header = request.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m ? tokenPrincipal(env.DB, m[1]!) : null;
}

function integerParam(url: URL, name: string, fallback: number | null): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  return /^\d{1,15}$/.test(raw) ? Number(raw) : Number.NaN;
}

/** /cli/<parts>: the device login, then the token-checked stream. */
export async function cli(request: Request, env: Env, parts: string[]): Promise<Response> {
  if (!(await env.CLI_LIMIT.limit({ key: `ip:${clientAddress(request)}` })).success) return json({ error: "rate limited; try again in a minute" }, 429, RETRY_AFTER);
  const method = request.method;
  const [version, head, sub, ...rest] = parts;
  if (version !== "v1" || rest.length) return json({ error: "not found" }, 404);

  if (head === "device" && !sub && method === "POST") {
    if (!(await env.CLI_DEVICE_LIMIT.limit({ key: `ip:${clientAddress(request)}` })).success) {
      return json({ error: "too many sign-ins started; try again in a minute" }, 429, RETRY_AFTER);
    }
    const b = await jsonBody(request);
    const country = (request as Request & { cf?: { country?: string } }).cf?.country;
    const from = request.headers.get("cf-connecting-ip");
    const started = await startDevice(env.DB, cleanLabel(b.label), from ? `${from}${country ? ` (${country})` : ""}` : null);
    return json({
      device_code: started.deviceCode,
      user_code: formatUserCode(started.userCode),
      verification_uri: `${env.PUBLIC_URL.replace(/\/+$/, "")}/device`,
      expires_in: started.expiresIn,
      interval: started.interval,
    });
  }
  if (head === "device" && sub === "token" && method === "POST") {
    const b = await jsonBody(request);
    const r = await pollDevice(env.DB, typeof b.device_code === "string" ? b.device_code : "");
    return r.status === "issued" ? tokenResponse(r) : json({ error: r.status }, 400, NO_STORE);
  }
  if (head === "token" && !sub && method === "POST") {
    const b = await jsonBody(request);
    if (b.grant_type !== "refresh_token") return json({ error: "unsupported_grant_type" }, 400, NO_STORE);
    if (typeof b.refresh_token !== "string" || !b.refresh_token) return json({ error: "invalid_request", error_description: "refresh_token is required" }, 400, NO_STORE);
    const r = await refreshSignIn(env.DB, b.refresh_token);
    if (r.status === "issued") return tokenResponse(r);
    const why = r.replay
      ? "that refresh token was already used, so this sign-in is revoked; sign in again"
      : "the refresh token is unknown, expired or revoked; sign in again";
    return json({ error: "invalid_grant", error_description: why }, 400, NO_STORE);
  }

  const who = await bearer(request, env);
  if (who === "expired") return unauthorized("the access token expired; refresh it");
  if (!who) return unauthorized("the access token is missing, unknown or revoked; refresh it, or sign in again");
  if (!who.scopes.includes("read")) return json({ error: "insufficient_scope", error_description: "this token may not read the stream" }, 403);

  if (head === "whoami" && !sub && method === "GET") {
    return json({
      user: { id: who.userId, email: who.email },
      token: { id: who.tokenId, label: who.label, scopes: who.scopes, created_at: who.createdAt, expires_at: who.expiresAt },
      head: await streamHead(env.DB, who.userId),
      consumers: await listConsumers(env.DB, who.userId),
    });
  }
  if (head === "events" && !sub && method === "GET") {
    const url = new URL(request.url);
    const after = integerParam(url, "after", null);
    const limit = integerParam(url, "limit", 50);
    if (after === null) return json({ error: "after is required: 0 for everything kept, or head from whoami to start from now" }, 400);
    if (!Number.isSafeInteger(after)) return json({ error: "after must be a non-negative integer" }, 400);
    if (!Number.isInteger(limit) || limit! < 1 || limit! > 200) return json({ error: "limit must be an integer from 1 to 200" }, 400);
    const page = await readEvents(env.DB, who.userId, after, limit!);
    if (page.gone) {
      return json({ error: "this cursor is older than the stream keeps; resume after kept_after, accepting the gap", kept_after: page.keptAfter, head: page.head }, 410);
    }
    return json({ events: page.events, head: page.head, next: page.next, has_more: page.hasMore, kept_after: page.keptAfter });
  }
  if (head === "ack" && !sub && method === "POST") {
    const b = await jsonBody(request);
    const consumer = await ack(env.DB, who.userId, typeof b.consumer === "string" ? b.consumer : "", typeof b.through === "number" ? b.through : Number.NaN);
    return json({ ok: true, consumer });
  }
  if (head === "logout" && !sub && method === "POST") {
    await revokeToken(env.DB, who.userId, who.tokenId);
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}

// ---- the approval page ------------------------------------------------------------------------

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function devicePage(title: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<meta name="color-scheme" content="light dark"><meta name="robots" content="noindex"><title>${esc(title)}</title>` +
      `<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 16px;background:Canvas;color:CanvasText}` +
      `h1{font-size:1.25rem}dl{display:grid;grid-template-columns:auto 1fr;gap:4px 12px}dt{color:GrayText}dd{margin:0;overflow-wrap:anywhere}` +
      `input{font:inherit;font-size:1.25rem;letter-spacing:.1em;text-transform:uppercase;padding:6px 8px;width:12ch}` +
      `button{font:inherit;padding:6px 14px;margin:4px 8px 4px 0}.warn{border-left:3px solid #c66;padding-left:10px}</style>` +
      `<h1>${esc(title)}</h1>${body}<p><a href="/accounts">Accounts</a></p></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        // The Approve button must never sit under another site's frame or post anywhere else.
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
      },
    },
  );
}

function codeForm(message = ""): string {
  return (
    (message ? `<p class="warn">${esc(message)}</p>` : "") +
    `<p>Enter the code your terminal shows.</p>` +
    `<form method="get" action="/device"><input name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" ` +
    `aria-label="Code" placeholder="XXXX-XXXX" required> <button type="submit">Continue</button></form>`
  );
}

/** GET shows the code form or one waiting sign-in; POST approves or denies it. */
export async function device(request: Request, env: Env, who: Viewer): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET") {
    const typed = url.searchParams.get("code");
    if (typed === null) return devicePage("Command-line sign-in", codeForm());
    const code = normalizeUserCode(typed);
    const pending = code ? await pendingDevice(env.DB, code) : null;
    if (!pending) return devicePage("Command-line sign-in", codeForm("That code is not waiting for approval: it may be mistyped, expired or already used. Start again in your terminal if needed."), 404);
    return devicePage(
      "Approve this command-line sign-in?",
      `<dl><dt>Code</dt><dd>${esc(formatUserCode(pending.userCode))}</dd>` +
        `<dt>Terminal</dt><dd>${esc(pending.label)}</dd>` +
        `<dt>From</dt><dd>${esc(pending.requestedFrom ?? "unknown")}</dd>` +
        `<dt>Started</dt><dd>${esc(pending.createdAt)}</dd>` +
        `<dt>Signs in as</dt><dd>you (${esc(who.email)})</dd></dl>` +
        `<p>It will be able to read the new items arriving in your tray and record how far it has read. ` +
        `It cannot change items, settings, accounts or other sign-ins. You can revoke it on Accounts at any time.</p>` +
        `<p class="warn">Approve only a sign-in you started yourself, in a terminal you control, showing this same code.</p>` +
        `<form method="post" action="/device"><input type="hidden" name="code" value="${esc(pending.userCode)}">` +
        `<button type="submit" name="decision" value="approve">Approve</button>` +
        `<button type="submit" name="decision" value="deny">Deny</button></form>`,
    );
  }
  if (request.method !== "POST") return devicePage("Not found", "", 405);
  // A form post from another site carries the Access cookie too: only this origin's own page may decide.
  if (request.headers.get("origin") !== url.origin) return devicePage("Refused", "<p>That request did not come from this page.</p>", 403);
  if (!(request.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")) return devicePage("Refused", "<p>Unexpected form.</p>", 415);
  const form = await request.formData();
  const code = normalizeUserCode(String(form.get("code") ?? ""));
  const decision = String(form.get("decision") ?? "");
  if (!code || (decision !== "approve" && decision !== "deny")) return devicePage("Command-line sign-in", codeForm("Choose Approve or Deny for a waiting code."), 400);
  if (!(await decideDevice(env.DB, who.userId, code, decision === "approve"))) {
    return devicePage("Command-line sign-in", codeForm("That code is no longer waiting: it expired or was already decided. Start again in your terminal if needed."), 409);
  }
  return decision === "approve"
    ? devicePage("Approved", "<p>Return to your terminal: it finishes signing in on its own. The sign-in is listed under “Command-line sign-ins” on Accounts.</p>")
    : devicePage("Denied", "<p>The terminal was refused and holds nothing. You can close this page.</p>");
}
