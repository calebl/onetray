/**
 * Who a row belongs to. A user is a `users` row: an id that never changes (it is baked into account ids,
 * Durable Object names and webhook URLs) and the one Access email that signs in as it.
 * The owner is the one user with a fixed id; its row is created from OWNER_EMAIL the first time that email
 * signs in, and no code path ever rewrites a user's email. This module is the only place OWNER_ID may appear.
 */
import { nowIso } from "./util";

/** The owner's id: the first user, whose rows predate every other user's. */
const OWNER_ID = "owner";

export interface User {
  id: string;
  email: string;
}

/** A user id is safe to scope an account id with: non-empty, and never the `~` that ends the user part. */
export function isUserId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

/** A fresh, random user id for a user other than the owner (`u_` and 24 hex digits; never contains `~`). */
export function newUserId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `u_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The user whose account id this is: the part before the first `~` (`<user_id>~<source>-<identity id>`). */
export function userOfAccount(accountId: string): string {
  const at = accountId.indexOf("~");
  const userId = at > 0 ? accountId.slice(0, at) : "";
  if (!isUserId(userId)) throw new Error("account id is not user-scoped");
  return userId;
}

/** The user who signs in with this email (compared lower-case), or null when there is none. */
export async function userByEmail(db: D1Database, email: string): Promise<User | null> {
  const row = await db.prepare("SELECT id, email FROM users WHERE email = ?").bind(email.trim().toLowerCase()).first<User>();
  return row && isUserId(row.id) ? row : null;
}

/** The email a user signs in with, or null once their row is gone. */
export async function userEmail(db: D1Database, userId: string): Promise<string | null> {
  const row = await db.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string }>();
  return row ? row.email.trim().toLowerCase() : null;
}

/**
 * The owner's row, created from OWNER_EMAIL when it is missing. An existing owner row is never changed: when
 * it already holds another email, nothing is written and this email resolves to no user.
 */
export async function bootstrapOwner(db: D1Database, ownerEmail: string): Promise<User | null> {
  const email = ownerEmail.trim().toLowerCase();
  if (!email) return null;
  await db.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").bind(OWNER_ID, email, nowIso()).run();
  return userByEmail(db, email);
}
