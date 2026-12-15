import { env } from "cloudflare:workers";

/** Empty every table, so each test starts from a fresh tray. */
export async function resetDb(): Promise<void> {
  const tables = [
    "links", "mail_ids", "people", "ledger", "rules", "items", "identities", "groups", "oauth_states", "settings", "accounts",
    "api_token_hashes", "api_tokens", "device_codes", "consumers", "users",
  ];
  await env.DB.batch(tables.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
}
