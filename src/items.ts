/** The item a source hands to the tray, and the grouping inputs taken from it. */

export type AuthorRole = "agent" | "client" | "team" | "unknown";

export interface NewItem {
  externalKey: string;
  kind: string;
  kindLabel: string;
  accountLabel: string;
  authorId: string | null;
  authorName: string | null;
  authorEmail: string | null;
  authorRole: AuthorRole;
  title: string;
  text: string;
  textIsExcerpt: boolean;
  url: string | null;
  containerId: string | null;
  containerName: string | null;
  threadKey: string;
  createdAt: string;
}

export interface ItemLink {
  kind: "url" | "github-ref" | "basecamp-recording" | "sha";
  value: string;
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const GH_REF_RE = /\b([A-Za-z0-9][\w.-]*\/[\w.-]+)#(\d+)\b/g;
const SHA_RE = /\b[0-9a-f]{40}\b/g;

/** host (lower-case) + path, without query, fragment or trailing slash. */
export function normaliseUrl(raw: string): string | null {
  try {
    const u = new URL(raw.replace(/[.,;:!?]+$/, ""));
    return `${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/** Every URL and reference in an item's text and link, normalised, for the later grouping passes. */
export function extractLinks(text: string, url: string | null): ItemLink[] {
  const out = new Map<string, ItemLink>();
  const add = (l: ItemLink) => out.set(`${l.kind}\u0000${l.value}`, l);
  const urls = [...(text.match(URL_RE) ?? []), ...(url ? [url] : [])];
  for (const raw of urls) {
    const n = normaliseUrl(raw);
    if (!n) continue;
    add({ kind: "url", value: n });
    const gh = /^github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)/.exec(n);
    if (gh) add({ kind: "github-ref", value: `${gh[1]!.toLowerCase()}#${gh[2]}` });
    const bc = /basecamp(?:api)?\.com\/\d+\/buckets\/\d+\/[a-z_/]+\/(\d+)/.exec(n);
    if (bc) add({ kind: "basecamp-recording", value: bc[1]! });
    const frag = /#__recording_(\d+)/.exec(raw);
    if (frag) add({ kind: "basecamp-recording", value: frag[1]! });
  }
  for (const m of text.matchAll(GH_REF_RE)) add({ kind: "github-ref", value: `${m[1]!.toLowerCase()}#${m[2]}` });
  for (const m of text.matchAll(SHA_RE)) add({ kind: "sha", value: m[0] });
  return [...out.values()];
}
