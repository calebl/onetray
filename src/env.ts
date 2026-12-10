import type { AccountPoller } from "./account";

export interface Env {
  DB: D1Database;
  ACCOUNT: DurableObjectNamespace<AccountPoller>;
  ASSETS: Fetcher;
  /** https://onetray.app: OAuth redirect URIs and webhook URLs are built from it. */
  PUBLIC_URL: string;
  /** The Cloudflare Access team domain, e.g. "example.cloudflareaccess.com". */
  ACCESS_TEAM_DOMAIN: string;
  /** Secret: the Access application's audience tag. Unset: every signed-in path answers 403. */
  ACCESS_AUD?: string;
  /** Secret: the one email Access may sign in as. Unset: every signed-in path answers 403. */
  OWNER_EMAIL?: string;
  /** Secret, optional: comma-separated emails of agent seats (firstmate's Basecamp person): labelled "your agent", never connectable. */
  AGENT_EMAILS?: string;
  /** Secret: the Basecamp OAuth app's client id. */
  BASECAMP_CLIENT_ID?: string;
  /** Sent on every Basecamp request; Basecamp refuses requests without one. */
  USER_AGENT: string;
  /** Secret: base64 of 32 random bytes; the AES-GCM key every stored token is sealed with. */
  TOKEN_KEY?: string;
  /** Secret: the Basecamp OAuth app's client secret. */
  BASECAMP_CLIENT_SECRET?: string;
  /** Local development only (.dev.vars): "1" lets localhost requests in as OWNER_EMAIL without Access. */
  DEV_ALLOW_LOCAL?: string;
}

/** The only user today. Every row carries it, so a second user later needs no migration. */
export const OWNER_ID = "owner";
