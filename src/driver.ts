/**
 * What a source plugs into the AccountPoller. The poller owns everything every source shares: the sealed grant,
 * staging and committing a sign-in, one operation at a time, the alarm, and recording a failure or a halt. A
 * source's driver owns the rest: refreshing its grant, its identity check, its read and its limits.
 *
 * The poller picks the driver from the source named in the account id (`<user_id>~<source>-<identity id>`), so
 * every source runs in the one AccountPoller class: a new source needs no new Durable Object binding.
 */
import type { Env } from "./env";
import type { Seat } from "./basecamp/reader";

/** The default time between reads; a source may wait longer (GitHub's X-Poll-Interval), never less. */
export const POLL_MS = 30_000;
/** The wait after a failed read whose cause names no better time. */
export const RETRY_MS = 60_000;
/** How often a read re-asks the source who the grant belongs to. */
export const IDENTITY_EVERY_MS = 3600 * 1000;

/** A token answer from a platform's OAuth token endpoint. */
export interface OAuthToken {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

export interface Grant {
  access: string;
  refresh: string | null;
  expiresAt: number;
}

export interface Meta {
  accountId: string;
  identityId: string;
  identityName: string | null;
  identityEmail: string | null;
  /** The source's handle for the identity at sign-in (a GitHub login); absent for Basecamp. */
  login?: string | null;
  /** Basecamp only: the Basecamp accounts in the grant. Empty for other sources. */
  seats: Seat[];
  checkedAt: number;
  lastReadAt: number | null;
  halted: string | null;
  lastCause: string | null;
  notes: string[];
  /** Basecamp only: each project's wake webhook id, or null when it refused one. */
  webhooks: Record<string, number | null>;
  /** Basecamp only: the seat the next read starts at. */
  nextSeatIndex: number;
}

export interface ConnectInput {
  accountId: string;
  token: OAuthToken;
  identityId: string;
  identityName: string | null;
  identityEmail: string | null;
  login?: string | null;
  seats: Seat[];
}

/** One operation's view of the poller, bound to the connection it started under. */
export interface PollContext {
  readonly env: Env;
  readonly storage: DurableObjectStorage;
  readonly meta: Meta;
  /** False once a disconnect or a newer sign-in replaced the connection this operation started under. */
  active(): Promise<boolean>;
  /**
   * The checks every source makes before it refreshes or reads: the account's user still exists, the identity
   * email recorded at sign-in is still that user's Access email, and it is not an agent seat. Halts otherwise.
   */
  identity(): Promise<{ expected: string; agents: string[] } | null>;
  /** Seal and store a new token as the grant, keeping the previous refresh token when the answer has none. */
  saveGrant(token: OAuthToken, previousRefresh?: string | null): Promise<Grant>;
  /** A good read: record when and its notes, clear the last cause, and mark the account ok. False when superseded. */
  succeed(notes: string[]): Promise<boolean>;
  /** A failed read: record the cause on the account and retry after `retryMs` (null: do not re-arm). */
  fail(cause: string, retryMs: number | null): Promise<number | null>;
  /** The grant no longer reads as its user: stop until they sign in again. */
  halt(why: string): Promise<null>;
}

export interface SourceDriver {
  readonly source: string;
  /** Refuse a sign-in this driver cannot poll (for Basecamp, too many seats). */
  validate(input: ConnectInput): void;
  /** One read. Returns ms until the next read, or null to stop (halted or superseded). */
  read(ctx: PollContext, grant: Grant): Promise<number | null>;
  /** Forget the read cursors (not the grant), so the next read lists what is unread now. */
  resetCursors(storage: DurableObjectStorage, meta: Meta): Promise<void>;
}

/** The source an account id names: `<user_id>~<source>-<identity id>`. */
export function sourceOfAccount(accountId: string): string {
  const m = /^[^~]+~([a-z]+)-/.exec(accountId);
  if (!m) throw new Error("account id names no source");
  return m[1]!;
}
