/**
 * GitHub's OAuth App web flow: the owner signs in with their own GitHub account and grants exactly the
 * `notifications` and `user:email` scopes. OAuth App user tokens do not expire, so there is no refresh.
 */
import type { Fetch } from "../basecamp/api";
import type { Env } from "../env";
import type { OAuthApp } from "../settings";
import { GithubError } from "./api";
import type { GhToken } from "./types";

const GITHUB_WEB = "https://github.com";
/** The scopes onetray asks for, and the only ones it accepts: read notifications, and read verified emails. */
export const SCOPES = ["notifications", "user:email"] as const;

export function redirectUri(env: Env): string {
  return `${env.PUBLIC_URL.replace(/\/+$/, "")}/oauth/github/callback`;
}

export function authorizeUrl(env: Env, app: OAuthApp, state: string): string {
  const q = new URLSearchParams({
    client_id: app.clientId,
    redirect_uri: redirectUri(env),
    scope: SCOPES.join(" "),
    state,
    allow_signup: "false",
  });
  return `${GITHUB_WEB}/login/oauth/authorize?${q}`;
}

/** The scopes a token answer granted, from its comma-separated `scope`. */
export function grantedScopes(scope: string | undefined): string[] {
  return (scope ?? "")
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

/** True when the grant is exactly the scopes onetray asked for: nothing missing and nothing more. */
export function exactScopes(scope: string | undefined): boolean {
  const granted = grantedScopes(scope);
  return granted.length === SCOPES.length && SCOPES.every((s) => granted.includes(s));
}

export async function exchangeCode(env: Env, app: OAuthApp, code: string, fetcher: Fetch = (i, init) => fetch(i, init)): Promise<{ access_token: string; scope: string }> {
  const res = await fetcher(`${GITHUB_WEB}/login/oauth/access_token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", "user-agent": env.USER_AGENT },
    body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, code, redirect_uri: redirectUri(env) }),
  });
  if (!res.ok) throw new GithubError(`POST /login/oauth/access_token: HTTP ${res.status}`, res.status);
  let tok: GhToken;
  try {
    tok = (await res.json()) as GhToken;
  } catch {
    throw new GithubError("POST /login/oauth/access_token: unreadable JSON", res.status);
  }
  if (tok.error) throw new GithubError(`POST /login/oauth/access_token: ${tok.error}`, 400);
  if (!tok.access_token) throw new GithubError("POST /login/oauth/access_token: no access_token in the answer", res.status);
  return { access_token: tok.access_token, scope: tok.scope ?? "" };
}
