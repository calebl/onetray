/** AES-GCM sealing of stored tokens and OAuth app secrets under the TOKEN_KEY Worker secret. */
import { base64url, fromBase64 } from "./util";

async function key(secret: string | undefined): Promise<CryptoKey> {
  if (!secret) throw new Error("TOKEN_KEY is not set");
  const raw = fromBase64(secret);
  if (raw.length !== 32) throw new Error("TOKEN_KEY must be base64 of 32 bytes");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** "v1.<iv>.<ciphertext>", both base64url. */
export async function seal(secret: string | undefined, plain: string): Promise<string> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(secret), new TextEncoder().encode(plain));
  return `v1.${base64url(iv)}.${base64url(new Uint8Array(ct))}`;
}

export async function unseal(secret: string | undefined, sealed: string): Promise<string> {
  const [v, iv, ct] = sealed.split(".");
  if (v !== "v1" || !iv || !ct) throw new Error("unreadable sealed value");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(iv) }, await key(secret), fromBase64(ct));
  return new TextDecoder().decode(pt);
}
