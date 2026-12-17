/**
 * Each user's in-app settings: each platform's OAuth app (entered once on the Accounts page) and the
 * agent seats. Secret values are sealed with TOKEN_KEY before they reach D1 and are never returned by the API.
 * Every function reads or writes only the settings of the user it is given, whose `users` row already exists.
 */
import { seal, unseal } from "./crypto";
import type { Env } from "./env";
import { csv, nowIso } from "./util";

export interface OAuthApp {
  clientId: string;
  clientSecret: string;
}

async function get(db: D1Database, userId: string, keys: string[]): Promise<Map<string, { value: string; sealed: number; updated_at: string }>> {
  const r = await db
    .prepare(`SELECT key, value, sealed, updated_at FROM settings WHERE user_id = ? AND key IN (${keys.map(() => "?").join(",")})`)
    .bind(userId, ...keys)
    .all<{ key: string; value: string; sealed: number; updated_at: string }>();
  return new Map(r.results.map((row) => [row.key, row]));
}

/** The platforms whose OAuth app the user enters on the Accounts page, with where each app's values come from. */
export const APP_SOURCES = {
  basecamp: { name: "Basecamp", from: "launchpad.37signals.com" },
  github: { name: "GitHub", from: "github.com/settings/developers" },
} as const;

export type AppSource = keyof typeof APP_SOURCES;

export function isAppSource(source: string): source is AppSource {
  return Object.hasOwn(APP_SOURCES, source);
}

/** The OAuth app this user registered with `source`, or null until they have entered it. */
export async function oauthApp(env: Env, userId: string, source: AppSource): Promise<OAuthApp | null> {
  const rows = await get(env.DB, userId, [`${source}.client_id`, `${source}.client_secret`]);
  const id = rows.get(`${source}.client_id`);
  const secret = rows.get(`${source}.client_secret`);
  if (!id || !secret || secret.sealed !== 1) return null;
  return { clientId: id.value, clientSecret: await unseal(env.TOKEN_KEY, secret.value) };
}

/** First-time setup of this user's `source` app: the secret is sealed, and a saved app is never replaced here. */
export async function saveOAuthApp(env: Env, userId: string, source: AppSource, clientId: string, clientSecret: string): Promise<void> {
  const { name, from } = APP_SOURCES[source];
  const id = clientId.trim();
  const secret = clientSecret.trim();
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(id)) throw new SettingsError(`the client ID looks wrong: paste it from ${from}`);
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(secret)) throw new SettingsError(`the client secret looks wrong: paste it from ${from}`);
  const existing = await get(env.DB, userId, [`${source}.client_id`, `${source}.client_secret`]);
  if (existing.size) {
    if (existing.get(`${source}.client_secret`)?.sealed !== 1) throw new SettingsError(`the saved ${name} client secret is not sealed; remove the ${name} app settings and save it again`);
    throw new SettingsError(`the ${name} app is already saved`);
  }
  const sealed = await seal(env.TOKEN_KEY, secret);
  const now = nowIso();
  const put = "INSERT INTO settings (user_id, key, value, sealed, updated_at) VALUES (?, ?, ?, ?, ?)";
  await env.DB.batch([
    env.DB.prepare(put).bind(userId, `${source}.client_id`, id, 0, now),
    env.DB.prepare(put).bind(userId, `${source}.client_secret`, sealed, 1, now),
  ]);
}

/** The Basecamp OAuth app this user registered, or null until they have entered it. */
export function basecampApp(env: Env, userId: string): Promise<OAuthApp | null> {
  return oauthApp(env, userId, "basecamp");
}

/** The GitHub OAuth App this user registered, or null until they have entered it. */
export function githubApp(env: Env, userId: string): Promise<OAuthApp | null> {
  return oauthApp(env, userId, "github");
}

/** This user's agent seats' emails (lower-case): labelled "your agent" and never connectable. */
export async function agentEmails(env: Env, userId: string): Promise<string[]> {
  const row = (await get(env.DB, userId, ["agent_emails"])).get("agent_emails");
  return csv(row?.value);
}

export async function saveAgentEmails(env: Env, userId: string, userEmail: string, emails: string): Promise<string[]> {
  const list = csv(emails);
  const bad = list.find((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
  if (bad) throw new SettingsError(`"${bad}" is not an email address`);
  if (list.includes(userEmail.toLowerCase())) throw new SettingsError("your own email cannot be an agent seat");
  await env.DB.prepare(
    "INSERT INTO settings (user_id, key, value, sealed, updated_at) VALUES (?, 'agent_emails', ?, 0, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  )
    .bind(userId, list.join(","), nowIso())
    .run();
  return list;
}

interface PublicApp {
  configured: boolean;
  client_id: string | null;
  updated_at: string | null;
}

/** What the Accounts page shows: whether each app is set, its client ID, never a secret. */
export async function publicSettings(env: Env, userId: string): Promise<Record<AppSource, PublicApp> & { agent_emails: string[] }> {
  const sources = Object.keys(APP_SOURCES) as AppSource[];
  const rows = await get(env.DB, userId, [...sources.flatMap((s) => [`${s}.client_id`, `${s}.client_secret`]), "agent_emails"]);
  const app = (source: AppSource): PublicApp => {
    const id = rows.get(`${source}.client_id`);
    const secret = rows.get(`${source}.client_secret`);
    return { configured: !!id && secret?.sealed === 1, client_id: id?.value ?? null, updated_at: id?.updated_at ?? null };
  };
  return {
    basecamp: app("basecamp"),
    github: app("github"),
    agent_emails: csv(rows.get("agent_emails")?.value),
  };
}

export class SettingsError extends Error {}
