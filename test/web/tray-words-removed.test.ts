// The tray's rows for an item whose words were removed after it was processed (docs/onetray.md "Items"):
// the title and the link to its source stay, with one plain line saying the words are gone.
// public/app.js runs in Node against a stand-in DOM that keeps its children, so the page's text can be read back.
import { afterEach, expect, test, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

function node(tag = "div"): any {
  const listeners: Record<string, Function[]> = {};
  const n: any = {
    tag, children: [] as any[], listeners, hidden: false, value: "", dataset: {}, className: "", style: { setProperty() {} },
    classList: { toggle() {} },
    addEventListener(type: string, fn: Function) { (listeners[type] ??= []).push(fn); },
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    append(...kids: any[]) { n.children.push(...kids); },
    replaceChildren(...kids: any[]) { n.children = kids; },
    closest() { return null; }, querySelectorAll() { return []; }, showModal() {}, focus() {}, blur() {}, scrollIntoView() {},
  };
  const singles = new Map<string, any>();
  n.querySelector = (sel: string) => (singles.has(sel) ? singles.get(sel) : (singles.set(sel, node()), singles.get(sel)));
  Object.defineProperty(n, "textContent", { get: () => text(n), set: (v: string) => { n.children = [v]; } });
  return n;
}

function text(n: any): string {
  return typeof n === "string" ? n : n.children.map(text).join("");
}

const BASE = {
  source: "basecamp", account_label: "Honcho Design", kind_label: "commented", author_id: "2002", author_name: "Jane Doe", author_role: "team",
  container_id: "9", container_name: "Website", created_at: "2026-11-01T10:00:00.000Z", state: "processed", outcome: "done",
  processed_at: "2026-11-02T10:00:00.000Z", defer_until: null, url: "https://3.basecamp.com/1/buckets/9/comments/77",
};

async function trayWith(items: any[]) {
  const document = node();
  document.visibilityState = "visible";
  document.documentElement = node();
  document.createElement = (tag: string) => node(tag);
  document.createTextNode = (t: string) => t;
  const fetch = async (url: string) => ({
    ok: true, status: 200,
    json: async () => (url.startsWith("/api/items") ? { items, offset: 0, has_more: false, counts: { open: 0, deferred: 0, processed: items.length } } : { accounts: [], config: {} }),
  });
  const window = node();
  for (const [k, v] of Object.entries({ window, document, fetch, location: { pathname: "/" }, history: { pushState() {} }, Element: class {}, confirm: () => false })) vi.stubGlobal(k, v);
  const realSetInterval = globalThis.setInterval;
  vi.stubGlobal("setInterval", () => 0);
  vi.resetModules();
  await import("../../public/app.js");
  vi.stubGlobal("setInterval", realSetInterval);
  await new Promise((r) => setTimeout(r, 20));
  const list = document.querySelector("#list");
  const expand = async () => {
    const head = list.children[0].children[0];
    for (const fn of head.listeners.click) fn();
    await new Promise((r) => setTimeout(r, 5));
  };
  return { list, expand };
}

test("a processed item whose words were removed shows its title, its link and one line saying so, with no preview", async () => {
  const { list, expand } = await trayWith([
    { ...BASE, id: 1, title: "Re: Launch plan", text: "", text_is_excerpt: 0, text_purged_at: "2026-11-20T00:00:00.000Z" },
  ]);
  const row = text(list.children[0]);
  expect(row).toContain("Re: Launch plan");
  expect(row).not.toContain(" — ");
  expect(row).not.toContain("excerpt");
  await expand();
  const body = text(list.children[0]);
  expect(body).toContain("Its words were removed after it was processed.");
  expect(body).toContain("Open in Basecamp");
});

test("an item that still has its words shows them and no removed line", async () => {
  const { list, expand } = await trayWith([
    { ...BASE, id: 2, title: "Re: Launch plan", text: "Shipping Friday, please confirm", text_is_excerpt: 0, text_purged_at: null },
  ]);
  expect(text(list.children[0])).toContain("Re: Launch plan — Shipping Friday, please confirm");
  await expand();
  expect(text(list.children[0])).not.toContain("words were removed");
});
