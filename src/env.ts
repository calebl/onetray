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
  /** Secret: the owner's email; their `users` row is created from it on first sign-in. Unset: every signed-in path answers 403. */
  OWNER_EMAIL?: string;
  /** Sent on every Basecamp request; Basecamp refuses requests without one. */
  USER_AGENT: string;
  /** Secret: base64 of 32 random bytes; the AES-GCM key every stored token and OAuth app secret is sealed with. */
  TOKEN_KEY?: string;
  /** Every /cli request, per client address (wrangler.jsonc `ratelimits`). */
  CLI_LIMIT: RateLimit;
  /** Starting a command-line sign-in (POST /cli/v1/device), per client address. */
  CLI_DEVICE_LIMIT: RateLimit;
  /** Local development only (.dev.vars): "1" lets localhost requests in as OWNER_EMAIL without Access. */
  DEV_ALLOW_LOCAL?: string;
}
