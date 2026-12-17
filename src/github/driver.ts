/**
 * The GitHub driver for the AccountPoller. An OAuth App user token does not expire, so there is no refresh: a
 * refused token (401) halts the account for sign-in again. Every read checks that the account's user and the
 * verified email matched at sign-in still hold, re-asks GitHub hourly that the token is still the GitHub user
 * pinned at sign-in, reads the unread notifications, saves the items, and only then advances the cursor.
 *
 * GitHub asks pollers to wait X-Poll-Interval seconds between reads. A read never starts sooner than that (or
 * than 30 seconds): a wake-up, "Read now" or the cron's repair that comes early only re-arms the alarm.
 */
import { insertItems } from "../db";
import { IDENTITY_EVERY_MS, POLL_MS, RETRY_MS, type Grant, type PollContext, type SourceDriver } from "../driver";
import { userOfAccount } from "../users";
import { GithubApi, GithubBudgetSpent, GithubError } from "./api";
import { readNotifications, type GithubCursor } from "./reader";

/** Requests one read may make: the hourly identity check and two pages of notifications, with room to spare. */
export const READ_BUDGET = 5;
const CURSOR = "github:cursor";
const POLL = "github:poll";

interface PollState {
  /** No read starts before this time (ms): GitHub's X-Poll-Interval, or its rate-limit reset. */
  notBefore?: number;
}

async function waitUntil(ctx: PollContext, ms: number): Promise<number> {
  const notBefore = Date.now() + ms;
  await ctx.storage.put(POLL, { notBefore } satisfies PollState);
  return ms;
}

async function read(ctx: PollContext, grant: Grant): Promise<number | null> {
  const poll = (await ctx.storage.get<PollState>(POLL)) ?? {};
  const early = (poll.notBefore ?? 0) - Date.now();
  if (early > 0) return early; // GitHub's interval has not passed: no request, just the alarm
  const meta = ctx.meta;
  const id = meta.accountId;
  try {
    if (!(await ctx.identity())) return null;
    const api = new GithubApi(grant.access, ctx.env.USER_AGENT, READ_BUDGET);
    if (Date.now() - meta.checkedAt > IDENTITY_EVERY_MS) {
      const me = await api.user();
      if (!(await ctx.active())) return null;
      if (String(me.id) !== meta.identityId) {
        return ctx.halt(`this sign-in now resolves to GitHub user ${me.login ?? "?"} (${me.id}), not ${meta.login ?? meta.identityId}; sign in again`);
      }
      meta.checkedAt = Date.now();
    }
    const cursor = (await ctx.storage.get<GithubCursor>(CURSOR)) ?? {};
    if (!(await ctx.active())) return null;
    const res = await readNotifications(api, { login: meta.login ?? meta.identityId }, cursor);
    if (!(await ctx.active())) return null;
    const ins = await insertItems(ctx.env.DB, userOfAccount(id), id, "github", res.items); // save first ...
    if (!(await ctx.active())) return null;
    await ctx.storage.put(CURSOR, res.cursor); // ... then advance
    if (ins.added || ins.skipped || ins.reopened) {
      console.log(`${id}: ${ins.added} item(s) added, ${ins.reopened} reopened, ${ins.skipped} skipped by mute rules`);
    }
    if (!(await ctx.succeed([]))) return null;
    return waitUntil(ctx, Math.max(POLL_MS, (res.pollInterval ?? 0) * 1000));
  } catch (e) {
    if (!(await ctx.active())) return null;
    if (e instanceof GithubError && e.status === 401) return ctx.halt("GitHub refused the sign-in (401); sign in again");
    if (e instanceof GithubError && e.status === 429) {
      const retry = await waitUntil(ctx, Math.max(e.retryAfter ?? 60, 30) * 1000);
      return ctx.fail("rate limited by GitHub", retry);
    }
    if (e instanceof GithubBudgetSpent) return ctx.fail("request budget spent before the read finished", await waitUntil(ctx, POLL_MS));
    return ctx.fail((e as Error).message.slice(0, 300), await waitUntil(ctx, RETRY_MS));
  }
}

export const githubDriver: SourceDriver = {
  source: "github",
  validate(input) {
    if (input.seats.length) throw new Error("a GitHub sign-in has no seats");
    if (!input.login) throw new Error("a GitHub sign-in needs the login it was made with");
  },
  read,
  async resetCursors(storage) {
    await storage.delete(CURSOR); // the poll interval stays: clearing history never polls GitHub sooner
  },
};
