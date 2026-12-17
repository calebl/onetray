/**
 * AccountPoller: one Durable Object per connected sign-in (one Basecamp grant, one GitHub grant), named by the
 * account id. It alone holds the account's tokens (sealed with TOKEN_KEY) and its cursors, and it alone reads the
 * account, one read at a time, on its own alarm. A webhook only moves the alarm sooner; the alarm never
 * depends on a webhook, and the cron re-arms an alarm that was lost.
 *
 * The poller owns what every source shares: staging and committing a sign-in, the sealed grant, the alarm, and
 * recording a failure or a halt. Each read goes to the driver for the source the account id names
 * (src/driver.ts): it refreshes the grant when the source needs it, checks the grant still resolves to the person
 * who connected it (the identity check), reads, saves the items to D1, and only then advances its cursors.
 *
 * A poller acts only for the user its account id names (`<user_id>~...`): every D1 read and write is that
 * user's, and the identity check compares against that user's `users.email`. Once their row is gone, it halts.
 */
import { DurableObject } from "cloudflare:workers";
import { basecampDriver, registerWebhooks, type WebhookProgress } from "./basecamp/driver";
import { seal, unseal } from "./crypto";
import { clearImportedHistoryItems, setAccountStatus, upsertAccount, VerbError } from "./db";
import { sourceOfAccount, type ConnectInput, type Grant, type Meta, type OAuthToken, type PollContext, type SourceDriver } from "./driver";
import type { Env } from "./env";
import { githubDriver } from "./github/driver";
import { agentEmails } from "./settings";
import { userEmail, userOfAccount } from "./users";

export type { ConnectInput, Meta } from "./driver";

const DRIVERS: Record<string, SourceDriver> = { basecamp: basecampDriver, github: githubDriver };

/** The driver for the source an account id names; an account id naming no known source is refused. */
export function driverFor(accountId: string): SourceDriver {
  const driver = DRIVERS[sourceOfAccount(accountId)];
  if (!driver) throw new Error(`no driver for ${sourceOfAccount(accountId)} accounts`);
  return driver;
}

export interface AccountWrite {
  label: string;
  hookPath: string | null;
}

interface PendingSignIn {
  attempt: string;
  grant: string;
  accountId: string;
  identityId: string;
  identityName: string | null;
  identityEmail: string | null;
  login?: string | null;
  seats: Meta["seats"];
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

  private newGrant(token: OAuthToken, previousRefresh: string | null = null): Grant {
    return {
      access: token.access_token,
      refresh: token.refresh_token ?? previousRefresh,
      expiresAt: Date.now() + (token.expires_in ?? 14 * 24 * 3600) * 1000,
    };
  }

  private async saveGrant(token: OAuthToken, previousRefresh: string | null = null): Promise<Grant> {
    const grant = this.newGrant(token, previousRefresh);
    await this.ctx.storage.put("grant", await seal(this.env.TOKEN_KEY, JSON.stringify(grant)));
    return grant;
  }

  /** One operation's view of this poller, bound to the connection revision it started under. */
  private context(meta: Meta, revision: number): PollContext {
    return {
      env: this.env,
      storage: this.ctx.storage,
      meta,
      active: () => this.active(revision),
      identity: () => this.identityContext(meta, revision),
      saveGrant: (token, previousRefresh = null) => this.saveGrant(token, previousRefresh),
      succeed: (notes) => this.succeed(meta, notes, revision),
      fail: (cause, retryMs) => this.fail(meta, "error", cause, retryMs, revision),
      halt: (why) => this.halt(meta, why, revision),
    };
  }

  async stageSignIn(input: ConnectInput, attempt: string): Promise<void> {
    return this.serialize(async () => {
      driverFor(input.accountId).validate(input);
      const now = Date.now();
      const pending: PendingSignIn = {
        attempt,
        grant: await seal(this.env.TOKEN_KEY, JSON.stringify(this.newGrant(input.token))),
        accountId: input.accountId,
        identityId: input.identityId,
        identityName: input.identityName,
        identityEmail: input.identityEmail,
        login: input.login ?? null,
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
        source: sourceOfAccount(pending.accountId),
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
          ...(current.login ? { login: current.login } : {}),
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

  /**
   * A webhook or the owner asked for a read now: move the alarm sooner, at most one read per 5 seconds. A source
   * with its own minimum interval (GitHub) still keeps it: its read answers early with the time left.
   */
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
      const driver = driverFor(meta.accountId);
      await driver.resetCursors(this.ctx.storage, meta);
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

  /** One read, by the account's source driver. Returns ms until the next read, or null to stop (halted or not connected). */
  private async read(revision: number): Promise<number | null> {
    const meta = await this.meta();
    if (!meta || meta.halted || !(await this.active(revision))) return null;
    let grant: Grant;
    try {
      grant = await this.grant();
      if (!(await this.active(revision))) return null;
    } catch (e) {
      if (!(await this.active(revision))) return null;
      return this.fail(meta, "error", `stored grant unreadable (${(e as Error).message}); sign in again`, null, revision);
    }
    let driver: SourceDriver;
    try {
      driver = driverFor(meta.accountId);
    } catch (e) {
      return this.halt(meta, (e as Error).message, revision);
    }
    return driver.read(this.context(meta, revision), grant);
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

  /** Record a good read: when, its notes, and the account's status. */
  private async succeed(meta: Meta, notes: string[], revision: number): Promise<boolean> {
    meta.lastReadAt = Date.now();
    meta.notes = notes;
    if (meta.lastCause) console.log(`${meta.accountId}: reading again (was: ${meta.lastCause})`);
    meta.lastCause = null;
    if (!(await this.active(revision))) return false;
    await this.ctx.storage.put("meta", meta);
    if (!(await this.active(revision))) return false;
    await setAccountStatus(this.env.DB, userOfAccount(meta.accountId), meta.accountId, "ok", notes.length ? notes.join("; ").slice(0, 500) : null);
    return true;
  }

  /** Record a pass failure without rolling back any cursor state already saved; log each cause once. */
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
   * Basecamp only: the owner's explicit request to register a Basecamp webhook on each project they are in, as
   * wake signals to `payloadUrl`. Never automatic. Each call returns the progress it made within the request budget.
   */
  async registerWebhooks(payloadUrl: string): Promise<WebhookProgress> {
    return this.serialize(async () => {
      const revision = this.connectionRevision;
      const meta = await this.meta();
      if (!meta || meta.halted || !(await this.active(revision))) throw new Error("account is not connected");
      if (sourceOfAccount(meta.accountId) !== "basecamp") throw new VerbError("only Basecamp accounts have wake webhooks", 409);
      return registerWebhooks(this.context(meta, revision), await this.grant(), payloadUrl);
    });
  }
}

export function pollerStub(env: Env, accountId: string): DurableObjectStub<AccountPoller> {
  return env.ACCOUNT.get(env.ACCOUNT.idFromName(accountId));
}
