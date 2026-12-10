/** Basecamp's OAuth 2 web-server flow at Launchpad: the owner signs in with their own account. */
import type { Env } from "../env";
import type { OAuthApp } from "../settings";
import { BasecampError, LAUNCHPAD, type Fetch } from "./api";
import type { BcToken } from "./types";

export class RefreshRejected extends Error {}

export function redirectUri(env: Env): string {
  return `${env.PUBLIC_URL.replace(/\/+$/, "")}/oauth/basecamp/callback`;
}

export function authorizeUrl(env: Env, app: OAuthApp, state: string): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: app.clientId,
    redirect_uri: redirectUri(env),
    state,
  });
  return `${LAUNCHPAD}/authorization/new?${q}`;
}

async function tokenCall(env: Env, app: OAuthApp, params: Record<string, string>, fetcher: Fetch): Promise<BcToken> {
  const body = new URLSearchParams({ ...params, client_id: app.clientId, client_secret: app.clientSecret });
  const res = await fetcher(`${LAUNCHPAD}/authorization/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": env.USER_AGENT },
    body,
  });
  if (!res.ok) {
    const detail = await res.text();
    if (params.grant_type === "refresh_token" && (res.status === 400 || res.status === 401) && detail.includes("invalid_grant")) {
      throw new RefreshRejected(`POST /authorization/token (refresh_token): HTTP ${res.status} invalid_grant`);
    }
    const retryAfter = res.headers.get("retry-after");
    throw new BasecampError(
      `POST /authorization/token (${params.grant_type}): HTTP ${res.status}`,
      res.status,
      retryAfter ? Number(retryAfter) || null : null,
    );
  }
  const tok = (await res.json()) as BcToken;
  if (!tok.access_token) throw new BasecampError("POST /authorization/token: no access_token in the answer", res.status);
  return tok;
}

export function exchangeCode(env: Env, app: OAuthApp, code: string, fetcher: Fetch = (i, init) => fetch(i, init)): Promise<BcToken> {
  return tokenCall(env, app, { grant_type: "authorization_code", code, redirect_uri: redirectUri(env) }, fetcher);
}

export function refreshToken(env: Env, app: OAuthApp, refresh: string, fetcher: Fetch = (i, init) => fetch(i, init)): Promise<BcToken> {
  return tokenCall(env, app, { grant_type: "refresh_token", refresh_token: refresh }, fetcher);
}
