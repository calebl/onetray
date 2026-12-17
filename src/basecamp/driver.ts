/**
 * The Basecamp driver for the AccountPoller. Every read refreshes the token when it is near expiry, checks the
 * grant still resolves to the person who connected it (Launchpad's identity, and the person on every seat),
 * reads each seat, saves its items to D1, and only then advances that seat's cursors.
 */
import { insertItems } from "../db";
import { IDENTITY_EVERY_MS, POLL_MS, RETRY_MS, type Grant, type Meta, type PollContext, type SourceDriver } from "../driver";
import { basecampApp } from "../settings";
import { userOfAccount } from "../users";
import { BasecampApi, BasecampError, BudgetSpent } from "./api";
import { RefreshRejected, refreshToken } from "./oauth";
import { readSeat, type Seat, type SeatState } from "./reader";
import type { BcProject } from "./types";

export const MAX_SEATS = 10;
const REFRESH_BEFORE_MS = 2 * 24 * 3600 * 1000;
/** Requests one read may make: inside the Workers Free limit of 50 subrequests, with room for D1 and a refresh. */
export const READ_BUDGET = MAX_SEATS * 4;
const WEBHOOK_BUDGET = MAX_SEATS * 4 + 5;

/** A new access token from the refresh token, with the Basecamp app the account's user entered on the Accounts page. */
async function refresh(ctx: PollContext, grant: Grant): Promise<Grant | null> {
  if (!(await ctx.identity())) return null;
  const app = await basecampApp(ctx.env, userOfAccount(ctx.meta.accountId));
  if (!app) throw new Error("the Basecamp app is not set up on the Accounts page");
  return ctx.saveGrant(await refreshToken(ctx.env, app, grant.refresh!), grant.refresh);
}

async function verifyIdentity(ctx: PollContext, api: BasecampApi, force: boolean): Promise<string[] | null> {
  const identity = await ctx.identity();
  if (!identity) return null;
  const { expected, agents } = identity;
  const meta = ctx.meta;
  if (force || Date.now() - meta.checkedAt > IDENTITY_EVERY_MS) {
    const auth = await api.authorization();
    if (!(await ctx.active())) return null;
    const email = auth.identity?.email_address?.trim().toLowerCase() ?? "";
    if (String(auth.identity?.id) !== meta.identityId || email !== expected || agents.includes(email)) {
      const who = email || String(auth.identity?.id);
      await ctx.halt(`this sign-in now resolves to ${who}, not ${expected}; sign in again`);
      return null;
    }
    meta.checkedAt = Date.now();
  }
  return agents;
}

async function verifySeat(ctx: PollContext, api: BasecampApi, seat: Seat): Promise<boolean> {
  const me = await api.profile(seat.href);
  if (!(await ctx.active())) return false;
  if (me.id === seat.personId) return true;
  await ctx.halt(`${seat.name}: this sign-in now reads as person ${me.id} (${me.name ?? "?"}), not ${seat.personId}; sign in again`);
  return false;
}

/** One read of every seat. */
async function read(ctx: PollContext, initial: Grant): Promise<number | null> {
  const meta = ctx.meta;
  const db = ctx.env.DB;
  const id = meta.accountId;
  const userId = userOfAccount(id);
  let grant = initial;
  try {
    if (grant.refresh && grant.expiresAt - Date.now() < REFRESH_BEFORE_MS) {
      const refreshed = await refresh(ctx, grant);
      if (!refreshed || !(await ctx.active())) return null;
      grant = refreshed;
      meta.checkedAt = 0; // a new token: check who it is now
    }
    const api = new BasecampApi(grant.access, ctx.env.USER_AGENT, READ_BUDGET);
    const agents = await verifyIdentity(ctx, api, false);
    if (!agents) return null;
    for (const seat of meta.seats) {
      if (!(await verifySeat(ctx, api, seat))) return null;
    }
    const notes: string[] = [];
    let pending = 0;
    const start = meta.seats.length ? (meta.nextSeatIndex ?? 0) % meta.seats.length : 0;
    for (let n = 0; n < meta.seats.length; n++) {
      const index = (start + n) % meta.seats.length;
      const seat = meta.seats[index]!;
      meta.nextSeatIndex = (index + 1) % meta.seats.length;
      const key = `seat:${seat.accountId}`;
      const state = (await ctx.storage.get<SeatState>(key)) ?? {};
      if (!(await ctx.active())) return null;
      const res = await readSeat(api, seat, state, { agentEmails: agents });
      if (!(await ctx.active())) return null;
      const ins = await insertItems(db, userId, id, "basecamp", res.items); // save first ...
      if (!(await ctx.active())) return null;
      await ctx.storage.put(key, res.state); // ... then advance
      pending += res.pending;
      notes.push(...res.notes.map((note) => `${seat.name}: ${note}`), ...res.failed.map((f) => `${seat.name}: thread ${f}`));
      if (ins.added || ins.skipped || ins.reopened) {
        console.log(`${id} ${seat.name}: ${ins.added} item(s) added, ${ins.reopened} reopened, ${ins.skipped} skipped by mute rules`);
      }
    }
    if (!(await ctx.succeed(notes))) return null;
    return pending > 0 ? 10_000 : POLL_MS;
  } catch (e) {
    if (!(await ctx.active())) return null;
    if (e instanceof RefreshRejected) return ctx.halt("Basecamp rejected the refresh grant; sign in again");
    if (e instanceof BasecampError && e.status === 401) {
      if (grant.refresh && !meta.lastCause?.startsWith("401")) {
        try {
          if (!(await refresh(ctx, grant)) || !(await ctx.active())) return null;
          meta.checkedAt = 0;
          return ctx.fail("401: token refreshed, reading again", 2000);
        } catch (refreshError) {
          if (!(await ctx.active())) return null;
          if (refreshError instanceof RefreshRejected) return ctx.halt("Basecamp rejected the refresh grant; sign in again");
          if (refreshError instanceof BasecampError && refreshError.status === 429) {
            return ctx.fail("token refresh rate limited by Basecamp (429)", Math.max(refreshError.retryAfter ?? 30, 10) * 1000);
          }
          return ctx.fail(`token refresh failed: ${(refreshError as Error).message}`.slice(0, 300), RETRY_MS);
        }
      }
      return ctx.halt("Basecamp refused the sign-in (401); sign in again");
    }
    if (e instanceof BasecampError && e.status === 429) {
      return ctx.fail("rate limited by Basecamp (429)", Math.max(e.retryAfter ?? 30, 10) * 1000);
    }
    if (e instanceof BudgetSpent) return ctx.fail("request budget spent before the read finished", 10_000);
    return ctx.fail((e as Error).message.slice(0, 300), RETRY_MS);
  }
}

export const basecampDriver: SourceDriver = {
  source: "basecamp",
  validate(input) {
    if (input.seats.length > MAX_SEATS) throw new Error(`a Basecamp sign-in may contain at most ${MAX_SEATS} accounts`);
  },
  read,
  async resetCursors(storage: DurableObjectStorage, meta: Meta) {
    for (const seat of meta.seats) await storage.delete(`seat:${seat.accountId}`);
  },
};

export interface WebhookProgress {
  added: number;
  present: number;
  refused: number;
  newlyRefused: number;
  left: number;
}

/**
 * The owner's explicit request to register a Basecamp webhook on each project they are in, as wake signals
 * to `payloadUrl`. Never automatic. Each call returns the progress it made within the request budget.
 */
export async function registerWebhooks(ctx: PollContext, initial: Grant, payloadUrl: string): Promise<WebhookProgress> {
  const meta = ctx.meta;
  let grant = initial;
  if (grant.refresh && grant.expiresAt - Date.now() < REFRESH_BEFORE_MS) {
    const refreshed = await refresh(ctx, grant);
    if (!refreshed || !(await ctx.active())) throw new Error("account needs sign in again");
    grant = refreshed;
  }
  const api = new BasecampApi(grant.access, ctx.env.USER_AGENT, WEBHOOK_BUDGET);
  if (!(await verifyIdentity(ctx, api, true))) throw new Error("account needs sign in again");
  for (const seat of meta.seats) {
    if (!(await verifySeat(ctx, api, seat))) throw new Error("account needs sign in again");
  }
  const out: WebhookProgress = { added: 0, present: 0, refused: 0, newlyRefused: 0, left: 0 };
  seats: for (let seatIndex = 0; seatIndex < meta.seats.length; seatIndex++) {
    const seat = meta.seats[seatIndex]!;
    if (api.remaining() < 1) {
      out.left += meta.seats.length - seatIndex;
      break;
    }
    let projects: BcProject[];
    try {
      projects = await api.projects(seat.href);
      if (!(await ctx.active())) return out;
    } catch (e) {
      if (e instanceof BudgetSpent || (e instanceof BasecampError && e.status === 0)) {
        out.left += meta.seats.length - seatIndex;
        break;
      }
      throw e;
    }
    for (let projectIndex = 0; projectIndex < projects.length; projectIndex++) {
      const p = projects[projectIndex]!;
      const key = `${seat.accountId}:${p.id}`;
      if (Object.hasOwn(meta.webhooks, key)) {
        if (meta.webhooks[key] === null) out.refused++;
        else out.present++;
        continue;
      }
      if (api.remaining() < 4) {
        out.left += projects.length - projectIndex + meta.seats.length - seatIndex - 1;
        break seats;
      }
      try {
        const hooks = await api.webhooks(seat.href, p.id);
        if (!(await ctx.active())) return out;
        const had = hooks.find((h) => h.payload_url === payloadUrl);
        if (had) {
          meta.webhooks[key] = had.id;
          out.present++;
        } else {
          meta.webhooks[key] = (await api.createWebhook(seat.href, p.id, payloadUrl)).id;
          if (!(await ctx.active())) return out;
          out.added++;
        }
        await ctx.storage.put("meta", meta);
      } catch (e) {
        if (e instanceof BudgetSpent || (e instanceof BasecampError && e.status === 0)) {
          out.left += projects.length - projectIndex + meta.seats.length - seatIndex - 1;
          break seats;
        }
        if (e instanceof BasecampError && (e.status === 403 || e.status === 404)) {
          if (!(await ctx.active())) return out;
          meta.webhooks[key] = null;
          out.refused++;
          out.newlyRefused++;
          await ctx.storage.put("meta", meta);
        } else throw e;
      }
    }
  }
  if (await ctx.active()) await ctx.storage.put("meta", meta);
  return out;
}
