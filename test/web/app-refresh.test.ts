// Runs public/app.js in Node with a minimal stand-in DOM, to check what the page does when the tab is
// hidden and shown again. Every element is a forgiving stub; only listeners and fetch calls are recorded.
// The page is an ES module (it imports accounts-view.js), so it is imported as one, as the browser loads it.
import { afterEach, expect, test, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

function stubElement(): any {
  const listeners: Record<string, Function[]> = {};
  const el: any = {
    hidden: false, value: "", textContent: "", className: "", dataset: {}, style: { setProperty() {} },
    listeners,
    addEventListener(type: string, fn: Function) { (listeners[type] ??= []).push(fn); },
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    append() {}, replaceChildren() {}, closest() { return null; }, querySelector() { return stubElement(); },
    querySelectorAll() { return []; }, showModal() {}, focus() {}, blur() {}, scrollIntoView() {},
  };
  return el;
}

async function boot(path: string) {
  const document: any = stubElement();
  document.visibilityState = "visible";
  document.documentElement = stubElement();
  document.createElement = () => stubElement();
  document.createTextNode = (text: string) => ({ text });
  const fetches: string[] = [];
  const fetch = async (url: string) => {
    fetches.push(url);
    const body = url.startsWith("/api/settings") ? { basecamp: { configured: false } }
      : url.startsWith("/api/doctor") ? { config: {} }
      : url.startsWith("/api/accounts") ? { accounts: [] }
      : url.startsWith("/api/cli") ? { tokens: [], consumers: [] }
      : { items: [], offset: 0, has_more: false, counts: { open: 0, deferred: 0, processed: 0 } };
    return { ok: true, status: 200, json: async () => body };
  };
  const window: any = stubElement();
  const page = { window, document, fetch, location: { pathname: path }, history: { pushState() {} }, Element: class {}, confirm: () => false };
  for (const [name, value] of Object.entries(page)) vi.stubGlobal(name, value);
  const realSetInterval = globalThis.setInterval;
  vi.stubGlobal("setInterval", () => 0); // the page's 30-second refresh never runs here
  vi.resetModules(); // a fresh page per boot
  await import("../../public/app.js");
  vi.stubGlobal("setInterval", realSetInterval);
  await new Promise((r) => setTimeout(r, 20));
  return { document, fetches };
}

async function returnToTab(document: any) {
  document.visibilityState = "hidden";
  for (const fn of document.listeners.visibilitychange) fn();
  document.visibilityState = "visible";
  for (const fn of document.listeners.visibilitychange) fn();
  await new Promise((r) => setTimeout(r, 20));
}

test("returning to the accounts tab does not reload it, so a half-entered client ID and secret survive", async () => {
  const { document, fetches } = await boot("/accounts");
  expect(fetches.some((u) => u.startsWith("/api/settings"))).toBe(true);
  const before = fetches.length;
  await returnToTab(document);
  expect(fetches.slice(before)).toEqual([]);
});

test("returning to the tray tab still refreshes the items", async () => {
  const { document, fetches } = await boot("/");
  const before = fetches.length;
  await returnToTab(document);
  expect(fetches.slice(before).some((u) => u.startsWith("/api/items"))).toBe(true);
});
