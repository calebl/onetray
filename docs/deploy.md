# Deploying onetray

onetray runs as one Cloudflare Worker named `onetray` on the `onetray.app` custom domain.

## What exists on Cloudflare

| Resource | Name / value |
| --- | --- |
| Worker | `onetray`, custom domain `onetray.app`, cron `*/5 * * * *` |
| D1 | `onetray` (id in `wrangler.jsonc`), schema from `migrations/` |
| Durable Object | `AccountPoller` (SQLite-backed), one per connected sign-in |
| Access application | `onetray` on `onetray.app`: allow only the owner's email; session 168 hours |
| Access application | `onetray webhooks (bypass)` on `onetray.app/hooks`: Bypass for everyone (webhook senders cannot sign in; the Worker checks each path itself) |

Worker secrets (`wrangler secret list` shows names only):

| Secret | What |
| --- | --- |
| `OWNER_EMAIL` | the one email the Worker accepts from Access (must match the Access policy) |
| `ACCESS_AUD` | the `onetray` Access application's audience tag |
| `TOKEN_KEY` | base64 of 32 random bytes; seals every stored token. Losing it only means signing in again. |
| `BASECAMP_CLIENT_ID`, `BASECAMP_CLIENT_SECRET` | the Basecamp OAuth app (registered by the owner) |
| `AGENT_EMAILS` (optional) | comma-separated agent seat emails: labelled "your agent", refused at sign-in |

Unset, the Worker fails closed: without `OWNER_EMAIL` or `ACCESS_AUD` every signed-in path
answers 403; without the Basecamp app, "Connect Basecamp" says it is not set up.

## Commands

Every command takes the Cloudflare API token from the owner's 1Password vault for that
command only; it is never printed, logged or written to a file:

```sh
# schema changes first, before deploying code that needs them
CLOUDFLARE_API_TOKEN="$(OP_SERVICE_ACCOUNT_TOKEN="$(cat ~/.config/op/service-account-token)" op read 'op://Mate/dash.cloudflare.com API Token/credential')" \
  npx wrangler d1 migrations apply onetray --remote
CLOUDFLARE_API_TOKEN="$(OP_SERVICE_ACCOUNT_TOKEN="$(cat ~/.config/op/service-account-token)" op read 'op://Mate/dash.cloudflare.com API Token/credential')" \
  npx wrangler deploy
```

Setting a secret from the vault (the value goes from `op` straight to Wrangler; substitute the
vault item and field that hold it):

```sh
OP_SERVICE_ACCOUNT_TOKEN="$(cat ~/.config/op/service-account-token)" op read 'op://Mate/<item>/<field>' |
  CLOUDFLARE_API_TOKEN="$(OP_SERVICE_ACCOUNT_TOKEN="$(cat ~/.config/op/service-account-token)" op read 'op://Mate/dash.cloudflare.com API Token/credential')" \
  npx wrangler secret put BASECAMP_CLIENT_ID
```

## The Basecamp OAuth app (owner, once)

Register at <https://launchpad.37signals.com/integrations> while signed in to Basecamp as
yourself:

- Name: `onetray`
- Company / website: `https://onetray.app`
- Redirect URI: `https://onetray.app/oauth/basecamp/callback`
- Products: Basecamp

Keep the client id and secret in the 1Password "Mate" vault, then set them as the two Worker
secrets above. Then open <https://onetray.app/accounts>, choose "Connect Basecamp", and sign in
to Basecamp as yourself (never as an agent's seat).

## Local development

```sh
npm install
printf 'DEV_ALLOW_LOCAL=1\nOWNER_EMAIL=you@example.com\nTOKEN_KEY=%s\n' "$(head -c 32 /dev/urandom | base64)" > .dev.vars
npx wrangler d1 migrations apply onetray --local
npm run dev        # http://localhost:8787, signed in as OWNER_EMAIL without Access
npm run check      # typecheck and tests (inside workerd; no network)
```

`DEV_ALLOW_LOCAL` is honoured only for requests to localhost, and `.dev.vars` is never deployed.

## Plan

The account is on Workers Free. onetray fits its limits (each read makes at most 40 requests,
under the 50-subrequest limit), but Free allows 10 ms of CPU per invocation, which a large
`/my/readings.json` could exceed. If the Accounts page shows reads failing with a CPU limit,
Workers Paid ($5 a month) lifts it to 30 seconds.
