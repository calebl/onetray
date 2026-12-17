# Deploying onetray

onetray runs as one Cloudflare Worker named `onetray` on the `onetray.app` custom domain.

## What exists on Cloudflare

| Resource | Name / value |
| --- | --- |
| Worker | `onetray`, custom domain `onetray.app`, cron `*/5 * * * *` |
| D1 | `onetray` (id in `wrangler.jsonc`), schema from `migrations/` |
| Durable Object | `AccountPoller` (SQLite-backed), one per connected sign-in, Basecamp or GitHub |
| Access application | `onetray` on `onetray.app`: allow only the owner's email; session 168 hours |
| Access application | `onetray webhooks (bypass)` on `onetray.app/hooks`: Bypass for everyone (webhook senders cannot sign in; the Worker checks each path itself) |
| Access application | `onetray cli (bypass)` on `onetray.app/cli`: Bypass for everyone (an unattended terminal cannot sign in; the Worker checks each request's access token itself). Created by the owner, once: see "Command-line sign-ins" below |
| Rate limiting bindings | `CLI_LIMIT` (namespace `1001`: 120 requests a minute per client address on `/cli/*`) and `CLI_DEVICE_LIMIT` (namespace `1002`: 10 device-login starts a minute per address), declared in `wrangler.jsonc` and created by `wrangler deploy` |

Infrastructure secrets, set once by whoever deploys (`wrangler secret list` shows names only).
The owner never sets these:

| Secret | What |
| --- | --- |
| `OWNER_EMAIL` | the owner's email: the Worker creates the owner's user from it on first sign-in (must match the Access policy) |
| `ACCESS_AUD` | the `onetray` Access application's audience tag |
| `TOKEN_KEY` | base64 of 32 random bytes; seals every stored token and the OAuth app secrets entered in the app. |

Unset, the Worker fails closed: without `OWNER_EMAIL` or `ACCESS_AUD` every signed-in path
answers 403.

If `TOKEN_KEY` is lost, set a new key, then remove the Basecamp and GitHub app rows that the new
key cannot open before using the Accounts page again:

```sh
CLOUDFLARE_API_TOKEN="..." npx wrangler d1 execute onetray --remote \
  --command "DELETE FROM settings WHERE user_id = 'owner' AND key IN ('basecamp.client_id', 'basecamp.client_secret', 'github.client_id', 'github.client_secret')"
```

The owner can then re-enter each app on Accounts and sign in again. Existing items and
ledger history remain in D1.

Platform OAuth apps and agent seats are **not** Worker secrets: the owner enters them on the
Accounts page (see [onetray.md](onetray.md), "Setup without environment variables").

## Commands

Every command takes the Cloudflare API token from the owner's 1Password vault for that
command only; it is never printed, logged or written to a file:

```sh
# Enter the owner's email when prompted.
CLOUDFLARE_API_TOKEN="$(OP_SERVICE_ACCOUNT_TOKEN="$(cat ~/.config/op/service-account-token)" op read 'op://Mate/dash.cloudflare.com API Token/credential')" \
  npx wrangler secret put OWNER_EMAIL

# Enter the Access application's audience tag when prompted.
CLOUDFLARE_API_TOKEN="$(OP_SERVICE_ACCOUNT_TOKEN="$(cat ~/.config/op/service-account-token)" op read 'op://Mate/dash.cloudflare.com API Token/credential')" \
  npx wrangler secret put ACCESS_AUD

# Generate the token key directly into Wrangler's stdin; it is never printed or written to a file.
openssl rand -base64 32 | \
  CLOUDFLARE_API_TOKEN="$(OP_SERVICE_ACCOUNT_TOKEN="$(cat ~/.config/op/service-account-token)" op read 'op://Mate/dash.cloudflare.com API Token/credential')" \
  npx wrangler secret put TOKEN_KEY

# schema changes first, before deploying code that needs them
CLOUDFLARE_API_TOKEN="$(OP_SERVICE_ACCOUNT_TOKEN="$(cat ~/.config/op/service-account-token)" op read 'op://Mate/dash.cloudflare.com API Token/credential')" \
  npx wrangler d1 migrations apply onetray --remote
CLOUDFLARE_API_TOKEN="$(OP_SERVICE_ACCOUNT_TOKEN="$(cat ~/.config/op/service-account-token)" op read 'op://Mate/dash.cloudflare.com API Token/credential')" \
  npx wrangler deploy
```

## The Basecamp OAuth app (owner, once)

Basecamp requires an OAuth app; nothing else about connecting it happens outside onetray.
Register at <https://launchpad.37signals.com/integrations> while signed in to Basecamp as
yourself:

- Name: `onetray`
- Company / website: `https://onetray.app`
- Redirect URI: `https://onetray.app/oauth/basecamp/callback`
- Products: Basecamp

Then open <https://onetray.app/accounts>, paste the client ID and secret into "Basecamp", save,
and choose "Connect Basecamp", signing in to Basecamp as yourself (never as an agent's seat).
Keeping a copy of the client secret in the 1Password "Mate" vault is optional.

## The GitHub OAuth App (owner, once)

GitHub's notifications API accepts only an OAuth App user token or a classic personal access
token (a GitHub App cannot read notifications), so onetray uses an OAuth App the owner registers.
Register it at <https://github.com/settings/applications/new> (Settings, Developer settings,
OAuth Apps) while signed in to GitHub as yourself:

- Application name: `onetray`
- Homepage URL: `https://onetray.app`
- Authorization callback URL: `https://onetray.app/oauth/github/callback`
- Enable Device Flow: off

Generate a client secret, then open <https://onetray.app/accounts>, paste the client ID and
secret into "GitHub", save, and choose "Connect GitHub". Approve as yourself: onetray asks for
the `notifications` and `user:email` scopes only, and the GitHub account must have the email you
sign in to onetray with as a verified email. onetray never writes to GitHub. To revoke it later,
disconnect the account in onetray and revoke onetray at
<https://github.com/settings/applications>.

No migration and no new Cloudflare resource is needed for GitHub: it uses the existing `settings`
table and the existing `AccountPoller` Durable Object.

## Command-line sign-ins (owner, once)

The onetray command-line tool signs in with a device login approved on `/device` (see
[onetray.md](onetray.md), "Command-line sign-ins"). Its requests go to `/cli/*`, which must not
sit behind the `onetray` Access application, because a terminal running unattended cannot
complete an Access login. Before the first command-line sign-in, the owner adds one Access
application in the Cloudflare dashboard (Zero Trust, Access, Applications), the same way as the
webhook bypass:

- Type: Self-hosted. Name: `onetray cli (bypass)`.
- Application domain: `onetray.app`, path `cli`.
- One policy: action **Bypass**, include **Everyone**.

Leave `/device` alone: it stays under the `onetray` application, so approving a sign-in needs the
owner's Access login. Until the bypass exists, terminals get the Access login page instead of
JSON and cannot sign in; nothing else changes.

Apply `migrations/0006_cli_sign_ins.sql` before deploying the code that uses it (the
`migrations apply` command above). The rate limiting bindings need no dashboard step.

To check the bypass after deploying, `curl -s -X POST https://onetray.app/cli/v1/device -H
'content-type: application/json' -d '{"label":"bypass check"}'` must print JSON with a
`user_code` (the code simply expires unused), and `curl -s https://onetray.app/cli/v1/whoami`
must print `{"error":"invalid_token",…}` with HTTP 401, not an Access page.

## Local development

```sh
npm install
printf 'DEV_ALLOW_LOCAL=1\nOWNER_EMAIL=you@example.com\nTOKEN_KEY=%s\n' "$(head -c 32 /dev/urandom | base64)" > .dev.vars
npx wrangler d1 migrations apply onetray --local
npm run dev        # http://localhost:8787, signed in as OWNER_EMAIL without Access
npm run check      # typecheck; Worker tests in workerd and page tests in Node (no network)
```

`DEV_ALLOW_LOCAL` is honoured only for requests to localhost, and `.dev.vars` is never deployed.
Locally, `http://localhost:8787/device` approves a command-line sign-in as `OWNER_EMAIL`.

## Plan

The account is on Workers Free. One Basecamp sign-in is limited to 10 accounts so OAuth setup,
an hourly identity-check poll, and each budget-bounded wake-webhook registration call fit under
the 50-subrequest limit; the screen continues only while calls make progress, and polling covers
projects that remain without a wake webhook.
Each poll budgets at most 40 Basecamp requests. Workers Paid is the lever for raising that
account limit later. A GitHub poll makes one request when nothing changed (a 304), and budgets at
most five requests: five notification pages normally, or the hourly identity check and four pages.
It runs no sooner than GitHub's `X-Poll-Interval`. Free also allows 10 ms of CPU per invocation, which a large
`/my/readings.json` could exceed; Workers Paid ($5 a month) lifts it to 30 seconds.
