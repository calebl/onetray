/**
 * AccountPoller: one Durable Object per connected sign-in (one Basecamp grant), named by the account id.
 * It alone holds the account's tokens (sealed with TOKEN_KEY) and its cursors, and it alone reads the
 * account, one read at a time, on its own alarm. A webhook only moves the alarm sooner; the alarm never
 * depends on a webhook, and the cron re-arms an alarm that was lost.
 *
 * Every read: refresh the token when it is near expiry, check the grant still resolves to the person who
 * connected it (the identity check), read each seat, save its items to D1, and only then advance its cursors.
 *
 * A poller acts only for the user its account id names (`<user_id>~...`): every D1 read and write is that
 * user's, and the identity check compares against that user's `users.email`. Once their row is gone, it halts.
 */
import { DurableObject } from "cloudflare:workers";
import { BasecampApi, BasecampError, BudgetSpent } from "./basecamp/api";
import { RefreshRejected, refreshToken } from "./basecamp/oauth";
import { readSeat, type Seat, type SeatState } from "./basecamp/reader";
import type { BcProject, BcToken } from "./basecamp/types";
import { seal, unseal } from "./crypto";
import { clearImportedHistoryItems, insertItems, setAccountStatus, upsertAccount, VerbError } from "./db";
import type { Env } from "./env";
import { agentEmails, basecampApp } from "./settings";
import { userEmail, userOfAccount } from "./users";

export const POLL_MS = 30_000;
export const MAX_SEATS = 10;
const RETRY_MS = 60_000;
const REFRESH_BEFORE_MS = 2 * 24 * 3600 * 1000;
const IDENTITY_EVERY_MS = 3600 * 1000;
/** Requests one read may make: inside the Workers Free limit of 50 subrequests, with room for D1 and a refresh. */
export const READ_BUDGET = MAX_SEATS * 4;
const WEBHOOK_BUDGET = MAX_SEATS * 4 + 5;

interface Grant {
  access: string;
  refresh: string | null;
  expiresAt: number;
}

export interface Meta {
  accountId: string;
  identityId: string;
  identityName: string | null;
  identityEmail: string | null;
  seats: Seat[];
  checkedAt: number;
  lastReadAt: number | null;
  halted: string | null;
  lastCause: string | null;
  notes: string[];
  webhooks: Record<string, number | null>;
  nextSeatIndex: number;
}

export interface ConnectInput {
  accountId: string;
  token: BcToken;
  identityId: string;
  identityName: string | null;
  identityEmail: string | null;
  seats: Seat[];
}

export interface AccountWrite {
  label: string;
  hookPath: string;
}

interface PendingSignIn {
  attempt: string;
  grant: string;
  accountId: string;
  identityId: string;
  identityName: string | null;
  identityEmail: string | null;
  seats: Seat[];
  checkedAt: number;
  alarm: number;
}

export interface PollerStatus {
  connected: boolean;
  pendingSignIn: boolean;
  seats: string[];
  lastReadAt: string | null;
  halted: string | null;
  notes: string[];
  nextReadAt: string | null;
  webhooks: number;
}

export class AccountPoller extends DurableObject<Env> {
  private operation: Promise<void> = Promise.resolve();
  private connectionRevision = 0;
  private pendingAttempt: string | null | undefined;

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.operation.then(work, work);
    this.operation = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async active(revision: number): Promise<boolean> {
    if (revision !== this.connectionRevision) return false;
    const [meta, grant] = await Promise.all([this.ctx.storage.get<Meta>("meta"), this.ctx.storage.get<string>("grant")]);
    return revision === this.connectionRevision && !!meta && !!grant;
  }

  private async meta(): Promise<Meta | undefined> {
    return this.ctx.storage.get<Meta>("meta");
  }

  private async grant(): Promise<Grant> {
    const sealed = await this.ctx.storage.get<string>("grant");
    if (!sealed) throw new Error("no grant stored");
    return JSON.parse(await unseal(this.env.TOKEN_KEY, sealed)) as Grant;
  }

  private newGrant(token: BcToken, previousRefresh: string | null = null): Grant {
    return {
      access: token.access_token,
      refresh: token.refresh_token ?? previousRefresh,
      expiresAt: Date.now() + (token.expires_in ?? 14 * 24 * 3600) * 1000,
    };
  }

  private async saveGrant(token: BcToken, previousRefresh: string | null = null): Promise<Grant> {
    const grant = this.newGrant(token, previousRefresh);
    await this.ctx.storage.put("grant", await seal(this.env.TOKEN_KEY, JSON.stringify(grant)));
    return grant;
  }

  /** A new access token from the refresh token, with the Basecamp app the account's user entered on the Accounts page. */
  private async refresh(meta: Meta, grant: Grant, revision: number): Promise<Grant | null> {
    if (!(await this.identityContext(meta, revision))) return null;
    const app = await basecampApp(this.env, userOfAccount(meta.accountId));
    if (!app) throw new Error("the Basecamp app is not set up on the Accounts page");
    return this.saveGrant(await refreshToken(this.env, app, grant.refresh!), grant.refresh);
  }

  async stageSignIn(input: ConnectInput, attempt: string): Promise<void> {
    return this.serialize(async () => {
      if (input.seats.length > MAX_SEATS) throw new Error(`a Basecamp sign-in may contain at most ${MAX_SEATS} accounts`);
      const now = Date.now();
      const pending: PendingSignIn = {
        attempt,
        grant: await seal(this.env.TOKEN_KEY, JSON.stringify(this.newGrant(input.token))),
        accountId: input.accountId,
        identityId: input.identityId,
        identityName: input.identityName,
        identityEmail: input.identityEmail,
        seats: input.seats,
        checkedAt: now,
        alarm: now + 500,
      };
      await this.ctx.storage.put("pending-signin", pending);
      this.pendingAttempt = attempt;
    });
  }

  async commitSignIn(attempt: string, account: AccountWrite): Promise<void> {
    if (this.pendingAttempt === undefined || this.pendingAttempt === attempt) ++this.connectionRevision;
    return this.serialize(async () => {
      const pending = await this.ctx.storage.get<PendingSignIn>("pending-signin");
      if (!pending || pending.attempt !== attempt) throw new Error("this sign-in attempt was superseded");
      await upsertAccount(this.env.DB, userOfAccount(pending.accountId), {
        id: pending.accountId,
        source: "basecamp",
        identityId: pending.identityId,
        identityName: pending.identityName,
        identityEmail: pending.identityEmail,
        label: account.label,
        hookPath: account.hookPath,
      });
      await this.ctx.storage.transaction(async (storage) => {
        const current = await storage.get<PendingSignIn>("pending-signin");
        if (!current || current.attempt !== attempt) throw new Error("this sign-in attempt was superseded");
        const old = await storage.get<Meta>("meta");
        const meta: Meta = {
          accountId: current.accountId,
          identityId: current.identityId,
          identityName: current.identityName,
          identityEmail: current.identityEmail,
          seats: current.seats,
          checkedAt: current.checkedAt,
          lastReadAt: old?.lastReadAt ?? null,
          halted: null,
          lastCause: null,
          notes: [],
          webhooks: old?.webhooks ?? {},
          nextSeatIndex: old?.nextSeatIndex ?? 0,
        };
        await storage.put("grant", current.grant);
        await storage.put("meta", meta);
        await storage.delete("pending-signin");
        await storage.setAlarm(current.alarm);
      });
      this.pendingAttempt = null;
    });
  }

  async cancelSignIn(attempt: string): Promise<boolean> {
    return this.serialize(async () => {
      const cancelled = await this.ctx.storage.transaction(async (storage) => {
        const pending = await storage.get<PendingSignIn>("pending-signin");
        if (!pending || pending.attempt !== attempt) return false;
        await storage.delete("pending-signin");
        return true;
      });
      if (cancelled) {
        this.pendingAttempt = null;
        if ((await this.ctx.storage.get<string>("grant")) && (await this.meta()) && (await this.ctx.storage.getAlarm()) === null) {
          await this.ctx.storage.setAlarm(Date.now() + 1000);
        }
      }
      return cancelled;
    });
  }

  /** A webhook or the owner asked for a read now: move the alarm sooner, at most one read per 5 seconds. */
  async wake(): Promise<boolean> {
    return this.serialize(async () => {
      const meta = await this.meta();
      if (!meta || meta.halted || !(await this.ctx.storage.get<string>("grant"))) return false;
      const soon = Math.max(Date.now() + 1000, (meta.lastReadAt ?? 0) + 5000);
      const at = await this.ctx.storage.getAlarm();
      if (at === null || at > soon) await this.ctx.storage.setAlarm(soon);
      return true;
    });
  }

  /** The cron's repair: a connected, unhalted account with no alarm gets one. */
  async ensureAlarm(): Promise<boolean> {
    return this.serialize(async () => {
      const meta = await this.meta();
      if (!meta || meta.halted || !(await this.ctx.storage.get<string>("grant"))) return false;
      if ((await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(Date.now() + 1000);
        return true;
      }
      return false;
    });
  }

  async status(): Promise<PollerStatus> {
    return this.serialize(async () => {
      const [meta, grant, pendingSignIn, at] = await Promise.all([
        this.meta(),
        this.ctx.storage.get<string>("grant"),
        this.ctx.storage.get<PendingSignIn>("pending-signin"),
        this.ctx.storage.getAlarm(),
      ]);
      return {
        connected: !!meta && !!grant,
        pendingSignIn: !!pendingSignIn,
        seats: meta?.seats.map((s) => s.name) ?? [],
        lastReadAt: meta?.lastReadAt ? new Date(meta.lastReadAt).toISOString() : null,
        halted: meta?.halted ?? null,
        notes: meta?.notes ?? [],
        nextReadAt: at ? new Date(at).toISOString() : null,
        webhooks: Object.values(meta?.webhooks ?? {}).filter((id) => id !== null).length,
      };
    });
  }

  async clearImportedHistory(): Promise<number> {
    return this.serialize(async () => {
      const meta = await this.meta();
      if (!meta || !(await this.ctx.storage.get<string>("grant"))) throw new VerbError("account is not connected", 409);
      if (meta.halted) throw new VerbError("account is not polling", 409);
      for (const seat of meta.seats) await this.ctx.storage.delete(`seat:${seat.accountId}`);
      const cleared = await clearImportedHistoryItems(this.env.DB, userOfAccount(meta.accountId), meta.accountId);
      await this.ctx.storage.setAlarm(Date.now() + 1000);
      return cleared;
    });
  }

  /** Forget the grant and the cursors. Items and the ledger stay in D1. */
  async disconnect(): Promise<void> {
    ++this.connectionRevision;
    return this.serialize(async () => {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.pendingAttempt = null;
    });
  }

  override async alarm(): Promise<void> {
    return this.serialize(async () => {
      const revision = this.connectionRevision;
      const next = await this.read(revision);
      if (next !== null && (await this.active(revision))) await this.ctx.storage.setAlarm(Date.now() + next);
    });
  }

  /** One read of every seat. Returns ms until the next read, or null to stop (halted or not connected). */
  private async read(revision: number): Promise<number | null> {
    const meta = await this.meta();
    if (!meta || meta.halted || !(await this.active(revision))) return null;
    const db = this.env.DB;
    const id = meta.accountId;
    const userId = userOfAccount(id);
    let grant: Grant;
    try {
      grant = await this.grant();
      if (!(await this.active(revision))) return null;
    } catch (e) {
      if (!(await this.active(revision))) return null;
      return this.fail(meta, "error", `stored grant unreadable (${(e as Error).message}); sign in again`, null, revision);
    }
    try {
      if (grant.refresh && grant.expiresAt - Date.now() < REFRESH_BEFORE_MS) {
        const refreshed = await this.refresh(meta, grant, revision);
        if (!refreshed || !(await this.active(revision))) return null;
        grant = refreshed;
        meta.checkedAt = 0; // a new token: check who it is now
      }
      const api = new BasecampApi(grant.access, this.env.USER_AGENT, READ_BUDGET);
      const agents = await this.verifyIdentity(meta, api, false, revision);
      if (!agents) return null;
      for (const seat of meta.seats) {
        if (!(await this.verifySeat(meta, api, seat, revision))) return null;
      }
      const notes: string[] = [];
      let pending = 0;
      const start = meta.seats.length ? (meta.nextSeatIndex ?? 0) % meta.seats.length : 0;
      for (let n = 0; n < meta.seats.length; n++) {
        const index = (start + n) % meta.seats.length;
        const seat = meta.seats[index]!;
        meta.nextSeatIndex = (index + 1) % meta.seats.length;
        const key = `seat:${seat.accountId}`;
        const state = (await this.ctx.storage.get<SeatState>(key)) ?? {};
        if (!(await this.active(revision))) return null;
        const res = await readSeat(api, seat, state, { agentEmails: agents });
        if (!(await this.active(revision))) return null;
        const ins = await insertItems(db, userId, id, "basecamp", res.items); // save first ...
        if (!(await this.active(revision))) return null;
        await this.ctx.storage.put(key, res.state); // ... then advance
        pending += res.pending;
        notes.push(...res.notes.map((note) => `${seat.name}: ${note}`), ...res.failed.map((f) => `${seat.name}: thread ${f}`));
        if (ins.added || ins.skipped || ins.reopened) {
          console.log(`${id} ${seat.name}: ${ins.added} item(s) added, ${ins.reopened} reopened, ${ins.skipped} skipped by mute rules`);
        }
      }
      meta.lastReadAt = Date.now();
      meta.notes = notes;
      if (meta.lastCause) console.log(`${id}: reading again (was: ${meta.lastCause})`);
      meta.lastCause = null;
      if (!(await this.active(revision))) return null;
      await this.ctx.storage.put("meta", meta);
      if (!(await this.active(revision))) return null;
      await setAccountStatus(db, userId, id, "ok", notes.length ? notes.join("; ").slice(0, 500) : null);
      return pending > 0 ? 10_000 : POLL_MS;
    } catch (e) {
      if (!(await this.active(revision))) return null;
      if (e instanceof RefreshRejected) return this.halt(meta, "Basecamp rejected the refresh grant; sign in again", revision);
      if (e instanceof BasecampError && e.status === 401) {
        if (grant.refresh && !meta.lastCause?.startsWith("401")) {
          try {
            if (!(await this.refresh(meta, grant, revision)) || !(await this.active(revision))) return null;
            meta.checkedAt = 0;
            return this.fail(meta, "error", "401: token refreshed, reading again", 2000, revision);
          } catch (refreshError) {
            if (!(await this.active(revision))) return null;
            if (refreshError instanceof RefreshRejected) return this.halt(meta, "Basecamp rejected the refresh grant; sign in again", revision);
            if (refreshError instanceof BasecampError && refreshError.status === 429) {
              return this.fail(meta, "error", "token refresh rate limited by Basecamp (429)", Math.max(refreshError.retryAfter ?? 30, 10) * 1000, revision);
            }
            return this.fail(meta, "error", `token refresh failed: ${(refreshError as Error).message}`.slice(0, 300), RETRY_MS, revision);
          }
        }
        return this.halt(meta, "Basecamp refused the sign-in (401); sign in again", revision);
      }
      if (e instanceof BasecampError && e.status === 429) {
        return this.fail(meta, "error", "rate limited by Basecamp (429)", Math.max(e.retryAfter ?? 30, 10) * 1000, revision);
      }
      if (e instanceof BudgetSpent) return this.fail(meta, "error", "request budget spent before the read finished", 10_000, revision);
      return this.fail(meta, "error", (e as Error).message.slice(0, 300), RETRY_MS, revision);
    }
  }

  private async identityContext(meta: Meta, revision: number): Promise<{ expected: string; agents: string[] } | null> {
    const userId = userOfAccount(meta.accountId);
    const [expected, agents] = await Promise.all([userEmail(this.env.DB, userId), agentEmails(this.env, userId)]);
    if (!(await this.active(revision))) return null;
    if (!expected) {
      await this.halt(meta, "this sign-in's onetray user no longer exists", revision);
      return null;
    }
    if (meta.identityEmail?.toLowerCase() !== expected || agents.includes(expected)) {
      await this.halt(meta, `this sign-in must belong to ${expected}; sign in again`, revision);
      return null;
    }
    return { expected, agents };
  }

  private async verifyIdentity(meta: Meta, api: BasecampApi, force: boolean, revision: number): Promise<string[] | null> {
    const identity = await this.identityContext(meta, revision);
    if (!identity) return null;
    const { expected, agents } = identity;
    if (force || Date.now() - meta.checkedAt > IDENTITY_EVERY_MS) {
      const auth = await api.authorization();
      if (!(await this.active(revision))) return null;
      const email = auth.identity?.email_address?.trim().toLowerCase() ?? "";
      if (String(auth.identity?.id) !== meta.identityId || email !== expected || agents.includes(email)) {
        const who = email || String(auth.identity?.id);
        await this.halt(meta, `this sign-in now resolves to ${who}, not ${expected}; sign in again`, revision);
        return null;
      }
      meta.checkedAt = Date.now();
    }
    return agents;
  }

  private async verifySeat(meta: Meta, api: BasecampApi, seat: Seat, revision: number): Promise<boolean> {
    const me = await api.profile(seat.href);
    if (!(await this.active(revision))) return false;
    if (me.id === seat.personId) return true;
    await this.halt(meta, `${seat.name}: this sign-in now reads as person ${me.id} (${me.name ?? "?"}), not ${seat.personId}; sign in again`, revision);
    return false;
  }

  /** Record a pass failure without rolling back any seat state already saved; log each cause once. */
  private async fail(meta: Meta, status: string, cause: string, retryMs: number | null, revision: number): Promise<number | null> {
    if (!(await this.active(revision))) return null;
    if (meta.lastCause !== cause) console.log(`${meta.accountId}: read failed: ${cause}`);
    meta.lastCause = cause;
    await this.ctx.storage.put("meta", meta);
    if (!(await this.active(revision))) return null;
    await setAccountStatus(this.env.DB, userOfAccount(meta.accountId), meta.accountId, status, cause);
    return retryMs;
  }

  /** The grant no longer reads as the user who connected it (or that user is gone): do nothing until they sign in again. */
  private async halt(meta: Meta, why: string, revision: number): Promise<null> {
    if (!(await this.active(revision))) return null;
    console.log(`${meta.accountId}: halted: ${why}`);
    meta.halted = why;
    meta.lastCause = why;
    await this.ctx.storage.put("meta", meta);
    if (!(await this.active(revision))) return null;
    await setAccountStatus(this.env.DB, userOfAccount(meta.accountId), meta.accountId, "reauth", why);
    return null;
  }

  /**
   * The owner's explicit request to register a Basecamp webhook on each project they are in, as wake signals
   * to `payloadUrl`. Never automatic. Each call returns the progress it made within the request budget.
   */
  async registerWebhooks(payloadUrl: string): Promise<{ added: number; present: number; refused: number; newlyRefused: number; left: number }> {
    return this.serialize(async () => {
      const revision = this.connectionRevision;
      const meta = await this.meta();
      if (!meta || meta.halted || !(await this.active(revision))) throw new Error("account is not connected");
      let grant = await this.grant();
      if (grant.refresh && grant.expiresAt - Date.now() < REFRESH_BEFORE_MS) {
        const refreshed = await this.refresh(meta, grant, revision);
        if (!refreshed || !(await this.active(revision))) throw new Error("account needs sign in again");
        grant = refreshed;
      }
      const api = new BasecampApi(grant.access, this.env.USER_AGENT, WEBHOOK_BUDGET);
      if (!(await this.verifyIdentity(meta, api, true, revision))) throw new Error("account needs sign in again");
      for (const seat of meta.seats) {
        if (!(await this.verifySeat(meta, api, seat, revision))) throw new Error("account needs sign in again");
      }
      const out = { added: 0, present: 0, refused: 0, newlyRefused: 0, left: 0 };
      seats: for (let seatIndex = 0; seatIndex < meta.seats.length; seatIndex++) {
        const seat = meta.seats[seatIndex]!;
        if (api.remaining() < 1) {
          out.left += meta.seats.length - seatIndex;
          break;
        }
        let projects: BcProject[];
        try {
          projects = await api.projects(seat.href);
          if (!(await this.active(revision))) return out;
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
            if (!(await this.active(revision))) return out;
            const had = hooks.find((h) => h.payload_url === payloadUrl);
            if (had) {
              meta.webhooks[key] = had.id;
              out.present++;
            } else {
              meta.webhooks[key] = (await api.createWebhook(seat.href, p.id, payloadUrl)).id;
              if (!(await this.active(revision))) return out;
              out.added++;
            }
            await this.ctx.storage.put("meta", meta);
          } catch (e) {
            if (e instanceof BudgetSpent || (e instanceof BasecampError && e.status === 0)) {
              out.left += projects.length - projectIndex + meta.seats.length - seatIndex - 1;
              break seats;
            }
            if (e instanceof BasecampError && (e.status === 403 || e.status === 404)) {
              if (!(await this.active(revision))) return out;
              meta.webhooks[key] = null;
              out.refused++;
              out.newlyRefused++;
              await this.ctx.storage.put("meta", meta);
            } else throw e;
          }
        }
      }
      if (await this.active(revision)) await this.ctx.storage.put("meta", meta);
      return out;
    });
  }
}

export function pollerStub(env: Env, accountId: string): DurableObjectStub<AccountPoller> {
  return env.ACCOUNT.get(env.ACCOUNT.idFromName(accountId));
}
