/**
 * The owner's in-app settings: each platform's OAuth app (entered once on the Accounts page) and the
 * agent seats. Secret values are sealed with TOKEN_KEY before they reach D1 and are never returned by the API.
 */
import { seal, unseal } from "./crypto";
import { ensureOwner } from "./db";
import { OWNER_ID, type Env } from "./env";
import { csv, nowIso } from "./util";

export interface OAuthApp {
  clientId: string;
  clientSecret: string;
}

async function get(db: D1Database, keys: string[]): Promise<Map<string, { value: string; sealed: number; updated_at: string }>> {
  const r = await db
    .prepare(`SELECT key, value, sealed, updated_at FROM settings WHERE user_id = ? AND key IN (${keys.map(() => "?").join(",")})`)
    .bind(OWNER_ID, ...keys)
    .all<{ key: string; value: string; sealed: number; updated_at: string }>();
  return new Map(r.results.map((row) => [row.key, row]));
}

/** The Basecamp OAuth app the owner registered, or null until they have entered it. */
export async function basecampApp(env: Env): Promise<OAuthApp | null> {
  const rows = await get(env.DB, ["basecamp.client_id", "basecamp.client_secret"]);
  const id = rows.get("basecamp.client_id");
  const secret = rows.get("basecamp.client_secret");
  if (!id || !secret || secret.sealed !== 1) return null;
  return { clientId: id.value, clientSecret: await unseal(env.TOKEN_KEY, secret.value) };
}

export async function saveBasecampApp(env: Env, ownerEmail: string, clientId: string, clientSecret: string): Promise<void> {
  const id = clientId.trim();
  const secret = clientSecret.trim();
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(id)) throw new SettingsError("the client ID looks wrong: paste it from launchpad.37signals.com");
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(secret)) throw new SettingsError("the client secret looks wrong: paste it from launchpad.37signals.com");
  const existing = await get(env.DB, ["basecamp.client_id", "basecamp.client_secret"]);
  if (existing.size) {
    if (existing.get("basecamp.client_secret")?.sealed !== 1) throw new SettingsError("the saved Basecamp client secret is not sealed; remove the Basecamp app settings and save it again");
    throw new SettingsError("the Basecamp app is already saved");
  }
  const sealed = await seal(env.TOKEN_KEY, secret);
  const now = nowIso();
  await ensureOwner(env.DB, ownerEmail);
  const put = "INSERT INTO settings (user_id, key, value, sealed, updated_at) VALUES (?, ?, ?, ?, ?)";
  await env.DB.batch([
    env.DB.prepare(put).bind(OWNER_ID, "basecamp.client_id", id, 0, now),
    env.DB.prepare(put).bind(OWNER_ID, "basecamp.client_secret", sealed, 1, now),
  ]);
}

/** The agent seats' emails (lower-case): labelled "your agent" and never connectable. */
export async function agentEmails(env: Env): Promise<string[]> {
  const row = (await get(env.DB, ["agent_emails"])).get("agent_emails");
  return csv(row?.value);
}

export async function saveAgentEmails(env: Env, ownerEmail: string, emails: string): Promise<string[]> {
  const list = csv(emails);
  const bad = list.find((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
  if (bad) throw new SettingsError(`"${bad}" is not an email address`);
  if (list.includes(ownerEmail.toLowerCase())) throw new SettingsError("your own email cannot be an agent seat");
  await ensureOwner(env.DB, ownerEmail);
  await env.DB.prepare(
    "INSERT INTO settings (user_id, key, value, sealed, updated_at) VALUES (?, 'agent_emails', ?, 0, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  )
    .bind(OWNER_ID, list.join(","), nowIso())
    .run();
  return list;
}

/** What the Accounts page shows: whether each app is set, its client ID, never a secret. */
export async function publicSettings(env: Env): Promise<{ basecamp: { configured: boolean; client_id: string | null; updated_at: string | null }; agent_emails: string[] }> {
  const rows = await get(env.DB, ["basecamp.client_id", "basecamp.client_secret", "agent_emails"]);
  const id = rows.get("basecamp.client_id");
  const secret = rows.get("basecamp.client_secret");
  return {
    basecamp: { configured: !!id && secret?.sealed === 1, client_id: id?.value ?? null, updated_at: id?.updated_at ?? null },
    agent_emails: csv(rows.get("agent_emails")?.value),
  };
}

export class SettingsError extends Error {}
