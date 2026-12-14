/**
 * Who is asking: the Cloudflare Access JWT (Cf-Access-Jwt-Assertion), verified here against the team's
 * signing keys (RS256), its issuer, audience and expiry, and then its email against the `users` table.
 * Fails closed: with ACCESS_AUD or OWNER_EMAIL unset, nobody is let in.
 */
import type { Env } from "./env";
import { bootstrapOwner, userByEmail } from "./users";
import { fromBase64 } from "./util";

export interface Viewer {
  userId: string;
  email: string;
}

type Jwk = JsonWebKey & { kid?: string };
type KeyFetcher = (url: string) => Promise<{ keys: Jwk[] }>;

const keyCache = new Map<string, { at: number; keys: Jwk[] }>();

async function defaultFetchKeys(url: string): Promise<{ keys: Jwk[] }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
  return (await res.json()) as { keys: Jwk[] };
}

function decodePart<T>(part: string): T {
  return JSON.parse(new TextDecoder().decode(fromBase64(part))) as T;
}

async function teamKeys(team: string, fetchKeys: KeyFetcher, force = false): Promise<Jwk[]> {
  const url = `https://${team}/cdn-cgi/access/certs`;
  const hit = keyCache.get(url);
  if (hit && !force && Date.now() - hit.at < 10 * 60 * 1000) return hit.keys;
  const { keys } = await fetchKeys(url);
  keyCache.set(url, { at: Date.now(), keys });
  return keys;
}

/** The verified claims of an Access JWT, or null when any check fails. */
export async function verifyAccessJwt(
  token: string,
  team: string,
  aud: string,
  fetchKeys: KeyFetcher = defaultFetchKeys,
  now: number = Date.now(),
): Promise<Record<string, unknown> | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  let header: { alg?: string; kid?: string };
  let claims: Record<string, unknown>;
  try {
    header = decodePart(parts[0]!);
    claims = decodePart(parts[1]!);
  } catch {
    return null;
  }
  if (header.alg !== "RS256") return null;
  let keys = await teamKeys(team, fetchKeys);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    keys = await teamKeys(team, fetchKeys, true); // keys rotate: refetch once
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) return null;
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    fromBase64(parts[2]!),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!ok) return null;
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audience.includes(aud)) return null;
  if (claims.iss !== `https://${team}`) return null;
  const sec = now / 1000;
  if (typeof claims.exp !== "number" || claims.exp < sec) return null;
  if (typeof claims.nbf === "number" && claims.nbf > sec + 60) return null;
  return claims;
}

function isLocal(request: Request): boolean {
  const host = new URL(request.url).hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

/** The verified Access email, lower-case, or "" when the request carries no valid identity. */
async function accessEmail(request: Request, env: Env, owner: string, fetchKeys?: KeyFetcher): Promise<string> {
  if (env.DEV_ALLOW_LOCAL === "1" && isLocal(request)) return owner;
  if (!env.ACCESS_AUD || !env.ACCESS_TEAM_DOMAIN) return "";
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return "";
  let claims: Record<string, unknown> | null;
  try {
    claims = await verifyAccessJwt(token, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD, fetchKeys);
  } catch {
    return "";
  }
  return typeof claims?.email === "string" ? claims.email.trim().toLowerCase() : "";
}

/**
 * The user a valid Access identity signs in as: the `users` row with that email. The owner's row is created
 * from OWNER_EMAIL the first time it signs in. Any other email, or no valid identity, is null.
 */
export async function viewer(request: Request, env: Env, fetchKeys?: KeyFetcher): Promise<Viewer | null> {
  const owner = (env.OWNER_EMAIL || "").trim().toLowerCase();
  if (!owner) return null;
  const email = await accessEmail(request, env, owner, fetchKeys);
  if (!email) return null;
  const user = (await userByEmail(env.DB, email)) ?? (email === owner ? await bootstrapOwner(env.DB, owner) : null);
  return user ? { userId: user.id, email: user.email.trim().toLowerCase() } : null;
}
