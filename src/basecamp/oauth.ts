/** Basecamp's OAuth 2 web-server flow at Launchpad: the owner signs in with their own account. */
import type { Env } from "../env";
import { BasecampError, LAUNCHPAD, type Fetch } from "./api";
import type { BcToken } from "./types";

export function redirectUri(env: Env): string {
  return `${env.PUBLIC_URL.replace(/\/+$/, "")}/oauth/basecamp/callback`;
}

export function authorizeUrl(env: Env, state: string): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: env.BASECAMP_CLIENT_ID ?? "",
    redirect_uri: redirectUri(env),
    state,
  });
  return `${LAUNCHPAD}/authorization/new?${q}`;
}

async function tokenCall(env: Env, params: Record<string, string>, fetcher: Fetch): Promise<BcToken> {
  if (!env.BASECAMP_CLIENT_ID || !env.BASECAMP_CLIENT_SECRET) {
    throw new BasecampError("the Basecamp OAuth app is not configured (BASECAMP_CLIENT_ID, BASECAMP_CLIENT_SECRET)", 0);
  }
  const body = new URLSearchParams({
    ...params,
    client_id: env.BASECAMP_CLIENT_ID,
    client_secret: env.BASECAMP_CLIENT_SECRET,
  });
  const res = await fetcher(`${LAUNCHPAD}/authorization/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": env.USER_AGENT },
    body,
  });
  if (!res.ok) throw new BasecampError(`POST /authorization/token (${params.grant_type}): HTTP ${res.status}`, res.status);
  const tok = (await res.json()) as BcToken;
  if (!tok.access_token) throw new BasecampError("POST /authorization/token: no access_token in the answer", res.status);
  return tok;
}

export function exchangeCode(env: Env, code: string, fetcher: Fetch = (i, init) => fetch(i, init)): Promise<BcToken> {
  return tokenCall(
    env,
    { grant_type: "authorization_code", code, redirect_uri: redirectUri(env) },
    fetcher,
  );
}

export function refreshToken(env: Env, refresh: string, fetcher: Fetch = (i, init) => fetch(i, init)): Promise<BcToken> {
  return tokenCall(env, { grant_type: "refresh_token", refresh_token: refresh }, fetcher);
}
