// Runs public/app.js in Node with a minimal stand-in DOM, to check what the page does when the tab is
// hidden and shown again. Every element is a forgiving stub; only listeners and fetch calls are recorded.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { expect, test } from "vitest";

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../public/app.js"), "utf8");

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
      : { items: [], offset: 0, has_more: false, counts: { open: 0, deferred: 0, processed: 0 } };
    return { ok: true, status: 200, json: async () => body };
  };
  const window: any = stubElement();
  const context = vm.createContext({
    window, document, fetch, location: { pathname: path }, history: { pushState() {} },
    setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
    Intl, URLSearchParams, Date, Promise, Element: class {}, console, confirm: () => false,
  });
  vm.runInContext(source, context);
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
