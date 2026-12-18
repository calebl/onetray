# onetray

One person's single tray: unread notifications from every account you connect land in one
list, marked with where they came from, to be processed. Open an item where it lives, then
Done, Defer, Drop or Mute; Processed keeps every outcome with Undo.

Hosted at <https://onetray.app> on Cloudflare (a Worker, D1, one Durable Object per connected
account as its poller, a cron sweep, static assets, Cloudflare Access for the one owner).

It reads **Basecamp**: only the owner's notifications currently listed as unread by
`/my/readings.json`, with one item per unread comment or chat line they point at. It reads
**GitHub**: the owner's unread notifications, one item per unread thread activity, without
ever writing to GitHub. Gmail and Slack follow the same contract.

A terminal can sign in with a device login approved on onetray.app and follow its user's new
items as an event stream; the command-line tool lives in its own repository.

- [docs/onetray.md](docs/onetray.md): the contract (items, ledger, identity check, the Basecamp
  and GitHub sources, command-line sign-ins and the event stream, storage, hosting).
- [docs/deploy.md](docs/deploy.md): Cloudflare resources, secrets, the Basecamp and GitHub OAuth
  apps, local development.

Local development requires Node.js 22.12.0 or newer.

```sh
npm install
npm run check   # typecheck + tests
npm run coverage  # tests with Istanbul coverage summaries
npm run dev     # local, see docs/deploy.md
```

## License

MIT — see [LICENSE](LICENSE).
