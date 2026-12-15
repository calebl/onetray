/**
 * Command-line sign-ins: the device login (the shape of RFC 8628's device authorization grant) and the tokens
 * it issues, in the OAuth shape: a short-lived access token and a rotating refresh token (RFC 6749 §6).
 *
 * A terminal asks for a device code, the user approves its short code on /device while signed in through
 * Access, and the terminal collects an access token (an hour) and a refresh token (30 days unused, renewed on
 * each use). Every refresh consumes the refresh token and returns a new pair; using a consumed refresh token
 * again is a replay, and revokes the whole sign-in. A sign-in is the approving user's: it reads only that
 * user's stream, and every token of it is refused once it is revoked or that user's row is gone.
 * Only SHA-256 hashes of device codes and tokens reach D1, so a D1 export holds nothing that signs in.
 */
import { isUserId } from "./users";
import { nowIso, randomToken } from "./util";

/** How long a device login waits for approval and collection, in seconds. */
export const DEVICE_CODE_TTL = 600;
/** How often the terminal may poll for its token, in seconds. */
export const DEVICE_POLL_INTERVAL = 5;
/** How long an access token lasts, in seconds. */
export const ACCESS_TOKEN_TTL = 3600;
/** How long a refresh token lasts unused, in seconds; each refresh issues a new one with the full lifetime. */
export const REFRESH_TOKEN_TTL = 30 * 24 * 3600;
/** Every access token starts with this, and every refresh token with REFRESH_PREFIX, so a leaked one is recognisable. */
export const TOKEN_PREFIX = "ot_";
export const REFRESH_PREFIX = "otr_";
/** What a command-line sign-in may do in this version: read its user's stream and acknowledge it. */
export const CLI_SCOPES = ["read"] as const;
export type Scope = (typeof CLI_SCOPES)[number];

// RFC 8628 §6.1: consonants only, so a code never spells a word, and no 0/O or 1/I to mistype.
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8;
const LAST_USED_EVERY_MS = 60_000;
const LABEL_MAX = 100;

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newUserCode(): string {
  let out = "";
  while (out.length < USER_CODE_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(USER_CODE_LENGTH * 2))) {
      // 240 is the largest multiple of 20 below 256: rejecting the rest keeps every letter equally likely.
      if (b < 240 && out.length < USER_CODE_LENGTH) out += USER_CODE_ALPHABET[b % USER_CODE_ALPHABET.length];
    }
  }
  return out;
}

/** A stored user code as the user reads it: `KQJM-TZPB`. */
export function formatUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** What the user typed, as a stored user code (case, spaces and dashes ignored), or null when it cannot be one. */
export function normalizeUserCode(input: string): string | null {
  const code = input.toUpperCase().replace(/[\s-]+/g, "");
  if (code.length !== USER_CODE_LENGTH) return null;
  return [...code].every((c) => USER_CODE_ALPHABET.includes(c)) ? code : null;
}

/** A sign-in's label as the terminal sent it: one line of plain text, at most 100 characters. */
export function cleanLabel(input: unknown): string {
  const text = typeof input === "string" ? input.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim() : "";
  return text.slice(0, LABEL_MAX) || "command line";
}

function newTokenId(): string {
  return `tok_${[...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Forget every token hash past its expiry: an expired refresh token can no longer be replayed, only refused. */
function purgeExpired(db: D1Database, now: number): D1PreparedStatement {
  return db.prepare("DELETE FROM api_token_hashes WHERE expires_at <= ?").bind(nowIso(now));
}

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  expiresIn: number;
  interval: number;
}

/** Start a device login: a device code only the terminal holds, and a short user code to approve on /device. */
export async function startDevice(db: D1Database, label: string, requestedFrom: string | null, now = Date.now()): Promise<DeviceStart> {
  await db.prepare("DELETE FROM device_codes WHERE expires_at <= ?").bind(nowIso(now)).run();
  await purgeExpired(db, now).run();
  const deviceCode = randomToken(32);
  const deviceHash = await sha256Hex(deviceCode);
  for (let attempt = 0; ; attempt++) {
    const userCode = newUserCode();
    const res = await db
      .prepare(
        `INSERT INTO device_codes (device_hash, user_code, label, requested_from, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .bind(deviceHash, userCode, label, requestedFrom, nowIso(now), nowIso(now + DEVICE_CODE_TTL * 1000))
      .run();
    if (res.meta.changes === 1) return { deviceCode, userCode, expiresIn: DEVICE_CODE_TTL, interval: DEVICE_POLL_INTERVAL };
    if (attempt >= 4) throw new Error("could not allocate a device login code");
  }
}

export interface PendingDevice {
  userCode: string;
  label: string;
  requestedFrom: string | null;
  createdAt: string;
  expiresAt: string;
}

/** The device login waiting for a decision under this user code, or null when there is none or it expired. */
export async function pendingDevice(db: D1Database, userCode: string, now = Date.now()): Promise<PendingDevice | null> {
  const row = await db
    .prepare("SELECT user_code, label, requested_from, created_at, expires_at FROM device_codes WHERE user_code = ? AND status = 'pending' AND expires_at > ?")
    .bind(userCode, nowIso(now))
    .first<{ user_code: string; label: string; requested_from: string | null; created_at: string; expires_at: string }>();
  return row ? { userCode: row.user_code, label: row.label, requestedFrom: row.requested_from, createdAt: row.created_at, expiresAt: row.expires_at } : null;
}

/** Approve or deny a waiting device login as this user. True only when it was still waiting. */
export async function decideDevice(db: D1Database, userId: string, userCode: string, approve: boolean, now = Date.now()): Promise<boolean> {
  const res = await db
    .prepare("UPDATE device_codes SET status = ?, user_id = ?, decided_at = ? WHERE user_code = ? AND status = 'pending' AND expires_at > ?")
    .bind(approve ? "approved" : "denied", userId, nowIso(now), userCode, nowIso(now))
    .run();
  return res.meta.changes === 1;
}

/** An access and refresh token pair, as the terminal receives it once. */
export interface Issued {
  status: "issued";
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  refreshExpiresIn: number;
  tokenId: string;
  userId: string;
  email: string;
  scopes: string[];
}

interface Pair {
  accessToken: string;
  refreshToken: string;
  accessHash: string;
  refreshHash: string;
}

async function newPair(): Promise<Pair> {
  const accessToken = `${TOKEN_PREFIX}${randomToken(32)}`;
  const refreshToken = `${REFRESH_PREFIX}${randomToken(32)}`;
  return { accessToken, refreshToken, accessHash: await sha256Hex(accessToken), refreshHash: await sha256Hex(refreshToken) };
}

/**
 * The statements that store a pair's hashes for a live sign-in, each only when `guard` (an SQL condition that names
 * no table alias, with `guardBinds`) holds, and renew the sign-in's refresh expiry. They run inside the caller's
 * batch, so the pair lands only with what guards it.
 */
function storePair(db: D1Database, tokenId: string, pair: Pair, now: number, guard: string, guardBinds: unknown[]): D1PreparedStatement[] {
  const at = nowIso(now);
  const insert = (hash: string, kind: string, ttl: number) =>
    db
      .prepare(
        `INSERT INTO api_token_hashes (hash, token_id, user_id, kind, created_at, expires_at)
         SELECT ?, t.id, t.user_id, ?, ?, ? FROM api_tokens t WHERE t.id = ? AND t.revoked_at IS NULL AND ${guard}`,
      )
      .bind(hash, kind, at, nowIso(now + ttl * 1000), tokenId, ...guardBinds);
  return [
    insert(pair.accessHash, "access", ACCESS_TOKEN_TTL),
    insert(pair.refreshHash, "refresh", REFRESH_TOKEN_TTL),
    db
      .prepare(`UPDATE api_tokens SET refresh_expires_at = ? WHERE id = ? AND revoked_at IS NULL AND ${guard}`)
      .bind(nowIso(now + REFRESH_TOKEN_TTL * 1000), tokenId, ...guardBinds),
  ];
}

export type DevicePoll = Issued | { status: "authorization_pending" | "slow_down" | "access_denied" | "expired_token" | "invalid_grant" };

/**
 * The terminal's poll for its tokens. Once approved, the sign-in and its first token pair are made here, returned
 * once, and the device code is consumed in the same transaction, so two polls can never both collect it.
 */
export async function pollDevice(db: D1Database, deviceCode: string, now = Date.now()): Promise<DevicePoll> {
  if (!deviceCode) return { status: "invalid_grant" };
  const deviceHash = await sha256Hex(deviceCode);
  const row = await db
    .prepare("SELECT status, user_id, expires_at, last_polled_at FROM device_codes WHERE device_hash = ?")
    .bind(deviceHash)
    .first<{ status: string; user_id: string | null; expires_at: string; last_polled_at: string | null }>();
  if (!row) return { status: "invalid_grant" };
  if (Date.parse(row.expires_at) <= now) {
    await db.prepare("DELETE FROM device_codes WHERE device_hash = ?").bind(deviceHash).run();
    return { status: "expired_token" };
  }
  if (row.status === "denied") {
    await db.prepare("DELETE FROM device_codes WHERE device_hash = ?").bind(deviceHash).run();
    return { status: "access_denied" };
  }
  if (row.status !== "approved" || !row.user_id) {
    await db.prepare("UPDATE device_codes SET last_polled_at = ? WHERE device_hash = ?").bind(nowIso(now), deviceHash).run();
    const last = row.last_polled_at ? Date.parse(row.last_polled_at) : Number.NaN;
    return { status: now - last < DEVICE_POLL_INTERVAL * 1000 ? "slow_down" : "authorization_pending" };
  }
  const pair = await newPair();
  const tokenId = newTokenId();
  const at = nowIso(now);
  const res = await db.batch([
    db
      .prepare(
        `INSERT INTO api_tokens (id, user_id, approved_by, label, scopes, created_at, refresh_expires_at)
         SELECT ?, d.user_id, d.user_id, d.label, ?, ?, ? FROM device_codes d JOIN users u ON u.id = d.user_id
         WHERE d.device_hash = ? AND d.status = 'approved' AND d.expires_at > ?`,
      )
      .bind(tokenId, CLI_SCOPES.join(" "), at, nowIso(now + REFRESH_TOKEN_TTL * 1000), deviceHash, at),
    ...storePair(db, tokenId, pair, now, "1", []),
    db.prepare("DELETE FROM device_codes WHERE device_hash = ?").bind(deviceHash),
  ]);
  if (res[0]?.meta.changes !== 1) return { status: "invalid_grant" }; // already collected, or the approving user is gone
  const user = await db.prepare("SELECT email FROM users WHERE id = ?").bind(row.user_id).first<{ email: string }>();
  return {
    status: "issued",
    ...pair,
    expiresIn: ACCESS_TOKEN_TTL,
    refreshExpiresIn: REFRESH_TOKEN_TTL,
    tokenId,
    userId: row.user_id,
    email: user?.email ?? "",
    scopes: [...CLI_SCOPES],
  };
}

/**
 * Exchange a refresh token for a new pair (RFC 6749 §6), consuming it. A refresh token used a second time is a
 * replay: the whole sign-in is revoked, so whoever holds either copy must sign in again. An unknown, expired or
 * revoked refresh token is refused without revoking anything.
 */
export async function refreshSignIn(db: D1Database, refreshToken: string, now = Date.now()): Promise<Issued | { status: "invalid_grant"; replay?: true }> {
  if (!refreshToken.startsWith(REFRESH_PREFIX) || refreshToken.length > 200) return { status: "invalid_grant" };
  const hash = await sha256Hex(refreshToken);
  const row = await db
    .prepare(
      `SELECT h.token_id, h.expires_at, h.used_at, t.user_id, t.scopes, t.revoked_at, u.email
       FROM api_token_hashes h JOIN api_tokens t ON t.id = h.token_id LEFT JOIN users u ON u.id = t.user_id
       WHERE h.hash = ? AND h.kind = 'refresh'`,
    )
    .bind(hash)
    .first<{ token_id: string; expires_at: string; used_at: string | null; user_id: string; scopes: string; revoked_at: string | null; email: string | null }>();
  if (!row || row.revoked_at || !row.email || Date.parse(row.expires_at) <= now) return { status: "invalid_grant" };
  if (row.used_at) {
    await revokeSignIn(db, row.token_id, now);
    return { status: "invalid_grant", replay: true };
  }
  const pair = await newPair();
  const at = nowIso(now);
  // Consume the old refresh token, naming its successor; the new pair is stored only by the batch that consumed it.
  const won = "EXISTS (SELECT 1 FROM api_token_hashes w WHERE w.hash = ? AND w.replaced_by = ?)";
  const res = await db.batch([
    db
      .prepare("UPDATE api_token_hashes SET used_at = ?, replaced_by = ? WHERE hash = ? AND kind = 'refresh' AND used_at IS NULL AND expires_at > ?")
      .bind(at, pair.refreshHash, hash, at),
    ...storePair(db, row.token_id, pair, now, won, [hash, pair.refreshHash]),
    purgeExpired(db, now),
  ]);
  // Never return a pair unless both of its hashes actually landed. A concurrent delete normally makes the
  // consume report zero changes; checking the guarded inserts too also covers a row disappearing while the
  // update is being evaluated (and prevents handing the terminal tokens that D1 cannot subsequently accept).
  if (res[0]?.meta.changes !== 1 || res[1]?.meta.changes !== 1 || res[2]?.meta.changes !== 1) {
    const replay = await db
      .prepare(
        `SELECT 1 FROM api_token_hashes h JOIN api_tokens t ON t.id = h.token_id
         WHERE h.hash = ? AND h.kind = 'refresh' AND h.used_at IS NOT NULL AND h.expires_at > ? AND t.revoked_at IS NULL`,
      )
      .bind(hash, at)
      .first();
    if (!replay) return { status: "invalid_grant" };
    await revokeSignIn(db, row.token_id, now);
    return { status: "invalid_grant", replay: true };
  }
  return {
    status: "issued",
    ...pair,
    expiresIn: ACCESS_TOKEN_TTL,
    refreshExpiresIn: REFRESH_TOKEN_TTL,
    tokenId: row.token_id,
    userId: row.user_id,
    email: row.email,
    scopes: row.scopes.split(" ").filter(Boolean),
  };
}

export interface TokenPrincipal {
  tokenId: string;
  userId: string;
  email: string;
  label: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string;
}

/**
 * Whose an access token is: its sign-in and that sign-in's user. `expired` for a known access token past its hour;
 * null for anything else: an unknown, malformed or refresh token, a revoked sign-in, or a user who is gone.
 * Records the sign-in's use at most once a minute.
 */
export async function tokenPrincipal(db: D1Database, token: string, now = Date.now()): Promise<TokenPrincipal | "expired" | null> {
  if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
  const row = await db
    .prepare(
      `SELECT h.expires_at, t.id, t.user_id, t.label, t.scopes, t.created_at, t.last_used_at, u.email
       FROM api_token_hashes h JOIN api_tokens t ON t.id = h.token_id JOIN users u ON u.id = t.user_id
       WHERE h.hash = ? AND h.kind = 'access' AND t.revoked_at IS NULL`,
    )
    .bind(await sha256Hex(token))
    .first<{ expires_at: string; id: string; user_id: string; label: string; scopes: string; created_at: string; last_used_at: string | null; email: string }>();
  if (!row || !isUserId(row.user_id)) return null;
  if (Date.parse(row.expires_at) <= now) return "expired";
  const lastUsed = row.last_used_at ? Date.parse(row.last_used_at) : Number.NaN;
  if (!(now - lastUsed < LAST_USED_EVERY_MS)) {
    await db
      .prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)")
      .bind(nowIso(now), row.id, nowIso(now - LAST_USED_EVERY_MS))
      .run();
  }
  return {
    tokenId: row.id,
    userId: row.user_id,
    email: row.email.trim().toLowerCase(),
    label: row.label,
    scopes: row.scopes.split(" ").filter(Boolean),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export interface TokenRow {
  id: string;
  label: string;
  scopes: string;
  created_at: string;
  last_used_at: string | null;
  refresh_expires_at: string;
}

/** This user's live command-line sign-ins, newest first: not revoked, and not expired unused. */
export async function listTokens(db: D1Database, userId: string, now = Date.now()): Promise<TokenRow[]> {
  const r = await db
    .prepare(
      `SELECT id, label, scopes, created_at, last_used_at, refresh_expires_at FROM api_tokens
       WHERE user_id = ? AND revoked_at IS NULL AND refresh_expires_at > ? ORDER BY created_at DESC, id`,
    )
    .bind(userId, nowIso(now))
    .all<TokenRow>();
  return r.results;
}

/** End a sign-in, whoever's it is: it is marked revoked and every token hash it holds is forgotten. */
async function revokeSignIn(db: D1Database, tokenId: string, now: number): Promise<void> {
  await db.batch([
    db.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(nowIso(now), tokenId),
    db.prepare("DELETE FROM api_token_hashes WHERE token_id = ?").bind(tokenId),
  ]);
}

/**
 * Revoke one of this user's sign-ins: its access and refresh tokens are all refused from their next use.
 * True when it was live; another user's sign-in id changes nothing.
 */
export async function revokeToken(db: D1Database, userId: string, tokenId: string, now = Date.now()): Promise<boolean> {
  const res = await db.batch([
    db.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL").bind(nowIso(now), tokenId, userId),
    db.prepare("DELETE FROM api_token_hashes WHERE token_id = ? AND user_id = ?").bind(tokenId, userId),
  ]);
  return res[0]?.meta.changes === 1;
}
