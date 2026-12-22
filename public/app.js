// onetray's screen: one list, oldest first, with Open / Deferred / Processed and a source filter.
// Every value from a source is put on the page as text (textContent), never as HTML.

import { canClearImportedHistory, cliTokenLine, connectState, consumerLine, hasWakeWebhooks, liveAccounts, SOURCES } from "./accounts-view.js";

const $ = (sel, el = document) => el.querySelector(sel);
const SOURCE_MARK = { basecamp: "BC", github: "GH", gmail: "M", slack: "SL" };
const SOURCE_NAME = { basecamp: "Basecamp", github: "GitHub", gmail: "Email", slack: "Slack" };
const OUTCOME = { done: "Done", dismissed: "Dropped", muted: "Muted", skipped: "Skipped by a mute" };

const state = {
  view: "open",
  items: [],
  counts: { open: 0, deferred: 0, processed: 0 },
  hasMore: false,
  offset: 0,
  sel: 0,
  open: new Set(), // expanded rows
  opened: new Set(), // rows routed back to their source this session: offer Done
  pending: new Set(),
  menu: null, // `${id}:defer` | `${id}:mute`
  loading: false,
  loadGeneration: 0,
};

// ---- the header stays pinned on iPhone, keyboard open too -------------------------------------
// The page never scrolls (body is fixed); the app is sized to the visual viewport and moved with it,
// so when the keyboard opens and iOS shifts the visual viewport, the header stays at its top.
function fitViewport() {
  const vv = window.visualViewport;
  const app = $("#app");
  if (!vv) return;
  document.documentElement.style.setProperty("--vvh", `${vv.height}px`);
  app.style.transform = vv.offsetTop ? `translateY(${vv.offsetTop}px)` : "";
}
if (window.visualViewport) {
  visualViewport.addEventListener("resize", fitViewport);
  visualViewport.addEventListener("scroll", fitViewport);
}
window.addEventListener("scroll", () => window.scrollTo(0, 0)); // iOS may scroll the page to a focused field
fitViewport();

// ---- API ---------------------------------------------------------------------------------------
async function api(path, body) {
  const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const res = await fetch(`/api/${path}`, { credentials: "same-origin", ...init });
  if (res.status === 403) throw new Error("Signed out, or not the owner. Reload to sign in.");
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function banner(msg, html) {
  const b = $("#banner");
  if (!msg && !html) {
    b.hidden = true;
    b.replaceChildren();
    return;
  }
  b.hidden = false;
  b.replaceChildren(...(html ?? [document.createTextNode(msg)]));
}

// ---- time --------------------------------------------------------------------------------------
const fmtFull = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const fmtDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const fmtTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
function dateValue(iso) {
  if (typeof iso !== "string" || !iso.trim()) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}
function formatDate(iso, formatter = fmtFull, fallback = "unknown time") {
  const date = dateValue(iso);
  return date ? formatter.format(date) : fallback;
}
function when(iso) {
  const d = dateValue(iso);
  if (!d) return "";
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins >= 0 && mins < 1) return "now";
  if (mins >= 0 && mins < 60) return `${mins}m`;
  const sameDay = new Date().toDateString() === d.toDateString();
  return formatDate(iso, sameDay ? fmtTime : fmtDay, "");
}
function tomorrowNine() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d;
}
function nextMondayNine() {
  const d = new Date();
  d.setDate(d.getDate() + (((8 - d.getDay()) % 7) || 7));
  d.setHours(9, 0, 0, 0);
  return d;
}

// ---- rendering ---------------------------------------------------------------------------------
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) e.append(kid);
  return e;
}

function rowFor(it, i) {
  const expanded = state.open.has(it.id);
  const who = el("span", { class: "who" }, el("b", {}, it.author_name || "Someone"), " ", it.kind_label,
    it.author_role === "agent" ? el("span", { class: "tag agent" }, "your agent") : null,
    it.author_role === "client" ? el("span", { class: "tag client" }, "client") : null,
    " · ", it.container_name || it.account_label);
  const head = el("button", { type: "button", class: "row-head", "aria-expanded": String(expanded), onclick: () => { select(i); toggle(it.id); } },
    el("span", { class: "mark", title: `${SOURCE_NAME[it.source] || it.source} · ${it.account_label}` }, SOURCE_MARK[it.source] || "?"),
    who,
    el("time", { class: "when", datetime: it.created_at, title: formatDate(it.created_at) }, when(it.created_at)),
    el("span", { class: "title" }, it.title, it.text && it.text !== it.title ? el("span", { class: "excerpt" }, ` — ${it.text.replace(/\s+/g, " ").slice(0, 160)}`) : null,
      it.text && it.text_is_excerpt ? el("span", { class: "excerpt-tag" }, "excerpt") : null),
    state.view === "processed" ? el("span", { class: "outcome" }, `${OUTCOME[it.outcome] || it.outcome} · ${it.processed_at ? formatDate(it.processed_at) : ""}`) : null,
    state.view === "deferred" && it.defer_until ? el("span", { class: "outcome" }, `Until ${formatDate(it.defer_until)}`) : null,
  );
  const li = el("li", { class: `row${i === state.sel ? " sel" : ""}`, "data-id": String(it.id) }, head);
  if (expanded) li.append(bodyFor(it));
  return li;
}

function bodyFor(it) {
  const processed = state.view === "processed";
  const deferredView = state.view === "deferred";
  const pending = state.pending.has(it.id);
  const acts = [];
  if (it.url) {
    acts.push(el("button", { class: state.opened.has(it.id) ? "" : "primary", onclick: () => openItem(it) }, `Open in ${SOURCE_NAME[it.source] || "source"} ↗`));
  }
  if (!processed) {
    acts.push(el("button", { class: state.opened.has(it.id) ? "primary" : "", disabled: pending, onclick: () => doneItem(it) }, "Done"));
    acts.push(el("button", { disabled: pending, onclick: () => toggleMenu(`${it.id}:defer`) }, "Defer…"));
    acts.push(el("button", { disabled: pending, onclick: () => dropItem(it) }, "Drop"));
    acts.push(el("button", { disabled: pending, onclick: () => toggleMenu(`${it.id}:mute`) }, "Mute…"));
  }
  if (processed || deferredView) acts.push(el("button", { disabled: pending, onclick: () => verb(it, "undo") }, processed ? "Undo" : "Back to Open"));
  if (state.opened.has(it.id) && !processed) acts.splice(1, 0, el("span", { class: "opened-hint" }, "Back from it? Mark it done."));

  const deferMenu = el("div", { class: "menu", hidden: state.menu !== `${it.id}:defer` },
    el("button", { disabled: pending, onclick: () => deferTo(it, new Date(Date.now() + 3600e3)) }, "In an hour"),
    el("button", { disabled: pending, onclick: () => deferTo(it, tomorrowNine()) }, "Tomorrow 9:00"),
    el("button", { disabled: pending, onclick: () => deferTo(it, nextMondayNine()) }, "Monday 9:00"),
    (() => {
      const input = el("input", { type: "datetime-local", "aria-label": "Defer until" });
      return el("span", {}, input, " ", el("button", { disabled: pending, onclick: () => input.value && deferTo(it, new Date(input.value)) }, "Defer"));
    })(),
  );
  const muteMenu = el("div", { class: "menu", hidden: state.menu !== `${it.id}:mute` },
    el("button", { disabled: pending, onclick: () => muteItem(it, "thread") }, "This thread"),
    it.author_id ? el("button", { disabled: pending, onclick: () => muteItem(it, "sender") }, `Everything from ${it.author_name || "this sender"}`) : null,
    it.container_id ? el("button", { disabled: pending, onclick: () => muteItem(it, "container") }, `Everything in ${it.container_name || "this project"}`) : null,
  );
  const body = el("div", { class: "body" },
    it.text_purged_at
      ? el("p", { class: "text" }, it.title, el("span", { class: "words-removed" }, " Its words were removed after it was processed."))
      : el("p", { class: "text" }, it.text || it.title, it.text_is_excerpt ? el("span", { class: "excerpt-tag" }, "excerpt") : null),
    el("div", { class: "where" }, `${SOURCE_NAME[it.source] || it.source} · ${it.account_label}${it.container_name ? ` · ${it.container_name}` : ""} · ${formatDate(it.created_at)}`),
    el("div", { class: "actions" }, acts),
    deferMenu,
    muteMenu,
  );
  if (processed) {
    const ol = el("ol", { class: "ledger" });
    body.append(ol);
    loadLedger(ol, it.id);
  }
  return body;
}

async function loadLedger(ol, id) {
  ol.replaceChildren(el("li", {}, "Loading history…"));
  try {
    const data = await api(`items/${id}`);
    ol.replaceChildren(...data.ledger.map((l) =>
      el("li", {}, `${formatDate(l.at)}: ${l.event}${l.via ? ` (${l.via})` : ""}${l.reason ? ` — ${l.reason}` : ""}${l.until ? ` until ${formatDate(l.until)}` : ""}`),
    ));
  } catch (error) {
    ol.replaceChildren(el("li", {}, `History could not be loaded: ${error.message} `, el("button", { onclick: () => loadLedger(ol, id) }, "Retry")));
  }
}

function render() {
  const list = $("#list");
  const rows = state.items.map(rowFor);
  if (state.hasMore) {
    rows.push(el("li", { class: "load-more" }, el("button", { disabled: state.loading, onclick: () => load(true) }, state.loading ? "Loading…" : "Load more")));
  }
  list.replaceChildren(...rows);
  for (const [k, v] of Object.entries(state.counts)) {
    const n = document.querySelector(`[data-count="${k}"]`);
    if (n) n.textContent = v ? String(v) : "";
  }
  const empty = $("#empty");
  empty.hidden = state.items.length > 0 || state.loading || state.view === "accounts";
  empty.textContent = { open: "Nothing to process.", deferred: "Nothing deferred.", processed: "Nothing processed yet." }[state.view] || "";
  document.title = state.view === "open" && state.counts.open ? `(${state.counts.open}) onetray` : "onetray";
}

function select(i, scroll = false) {
  if (!state.items.length) return;
  state.sel = Math.max(0, Math.min(i, state.items.length - 1));
  for (const [n, li] of [...$("#list").children].entries()) li.classList.toggle("sel", n === state.sel);
  if (scroll) $("#list").children[state.sel]?.scrollIntoView({ block: "nearest" });
}

function toggle(id) {
  if (state.open.has(id)) state.open.delete(id);
  else state.open.add(id);
  state.menu = null;
  render();
}

function toggleMenu(key) {
  state.menu = state.menu === key ? null : key;
  render();
}

// ---- verbs -------------------------------------------------------------------------------------
async function verb(it, name, body = {}) {
  if (state.pending.has(it.id)) return;
  state.pending.add(it.id);
  render();
  try {
    await api(`items/${it.id}/${name}`, body);
    state.items = name === "mute" || name === "undo" ? [] : state.items.filter((item) => item.id !== it.id);
    state.hasMore = false;
    state.sel = Math.min(state.sel, Math.max(state.items.length - 1, 0));
    state.open.delete(it.id);
    state.opened.delete(it.id);
    state.menu = null;
    render();
    await load();
  } catch (e) {
    banner(e.message);
  } finally {
    state.pending.delete(it.id);
    render();
  }
}
function doneItem(it) {
  verb(it, "done", { via: state.opened.has(it.id) ? "source" : "tray" });
}
function safeUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}
function openItem(it) {
  const url = safeUrl(it.url);
  if (!url) return banner("That item has no link to open.");
  window.open(url, "_blank", "noopener");
  state.opened.add(it.id);
  state.open.add(it.id);
  render();
}
function deferTo(it, date) {
  if (Number.isNaN(date.getTime())) return;
  verb(it, "defer", { until: date.toISOString() });
}
function dropItem(it) {
  const reason = window.prompt("Drop — a reason? (optional)", "");
  if (reason === null) return;
  verb(it, "drop", { reason });
}
function muteItem(it, scope) {
  verb(it, "mute", { scope });
}

// ---- loading -----------------------------------------------------------------------------------
async function load(more = false) {
  const generation = ++state.loadGeneration;
  if (state.view === "accounts") return loadAccounts(generation);
  state.loading = true;
  render();
  let loaded = false;
  const q = new URLSearchParams({ view: state.view, offset: String(more ? state.offset : 0), limit: "100" });
  if ($("#source").value) q.set("source", $("#source").value);
  try {
    const data = await api(`items?${q}`);
    if (generation !== state.loadGeneration) return;
    const keep = state.items[state.sel]?.id;
    const seen = new Set(state.items.map((item) => item.id));
    state.items = more ? [...state.items, ...data.items.filter((item) => !seen.has(item.id))] : data.items;
    state.offset = data.offset + data.items.length;
    state.hasMore = data.has_more;
    state.counts = data.counts;
    loaded = true;
    const at = state.items.findIndex((x) => x.id === keep);
    state.sel = at >= 0 ? at : Math.min(state.sel, Math.max(state.items.length - 1, 0));
    banner(null);
  } catch (e) {
    if (generation === state.loadGeneration) banner(e.message);
  } finally {
    if (generation === state.loadGeneration) {
      state.loading = false;
      render();
    }
  }
  if (loaded && generation === state.loadGeneration) checkAccounts(generation);
}

async function checkAccounts(generation) {
  try {
    const { accounts } = await api("accounts");
    if (generation !== state.loadGeneration) return;
    const live = accounts.filter((a) => a.status !== "disconnected");
    const bad = live.filter((a) => a.status === "reauth" || a.status === "error");
    $("#acct-dot").hidden = bad.length === 0 && live.length > 0;
    if (state.view !== "accounts" && live.length === 0) {
      banner(null, [document.createTextNode("No account connected yet. "), el("a", { href: "/accounts", "data-nav": true }, "Connect an account")]);
    } else if (state.view !== "accounts" && bad.some((a) => a.status === "reauth")) {
      banner(null, [document.createTextNode("An account needs you to sign in again. "), el("a", { href: "/accounts", "data-nav": true }, "Accounts")]);
    }
  } catch (error) {
    if (generation === state.loadGeneration) banner(`Account status could not be checked: ${error.message}`);
  }
}

let settingsCache = null;

/** Where each source's OAuth app is registered, and what the owner approves; `redirect` is the redirect URI element. */
const APP_STEPS = {
  basecamp: {
    register: (redirect) => ["At ", el("a", { href: "https://launchpad.37signals.com/integrations", target: "_blank", rel: "noopener" }, "launchpad.37signals.com/integrations"),
      ", signed in to Basecamp as yourself, register an app: name onetray, website https://onetray.app, redirect URI ", redirect, "."],
    approve: "Connect Basecamp and approve as yourself.",
  },
  github: {
    register: (redirect) => ["At ", el("a", { href: "https://github.com/settings/applications/new", target: "_blank", rel: "noopener" }, "github.com/settings/applications/new"),
      ", signed in to GitHub as yourself, register an OAuth App: name onetray, homepage https://onetray.app, authorization callback URL ", redirect, "."],
    approve: "Connect GitHub and approve as yourself. onetray asks only to read your notifications and your email addresses; one of your verified GitHub emails must be the email you sign in to onetray with. It never writes to GitHub.",
  },
};

/** Where to revoke a source's grant after disconnecting it. */
const REVOKE_AT = { basecamp: "launchpad.37signals.com", github: "github.com/settings/applications" };

/** A source's OAuth app, registered once with the platform and entered here: no environment variables, no deploy. */
function appSetup(source, accounts) {
  const s = settingsCache;
  const app = s[source] || {};
  const name = SOURCE_NAME[source] || source;
  const id = el("input", { type: "text", autocomplete: "off", spellcheck: "false", "aria-label": `${name} client ID`, placeholder: "Client ID", value: app.client_id || "" });
  const secret = el("input", { type: "password", autocomplete: "off", "aria-label": `${name} client secret`, placeholder: "Client secret" });
  const msg = el("div", { class: "meta" });
  const form = el("form", { class: "setup", onsubmit: async (e) => {
    e.preventDefault();
    try {
      await api(`settings/${source}`, { client_id: id.value, client_secret: secret.value });
      if (state.view === "accounts") loadAccounts();
    } catch (err) {
      msg.textContent = err.message;
    }
  } }, id, secret, el("button", { type: "submit", class: "primary" }, "Save"), msg);
  const redirect = el("code", {}, s[`${source}_redirect_uri`] || "");
  const steps = el("ol", { class: "meta steps" },
    el("li", {}, ...APP_STEPS[source].register(redirect)),
    el("li", {}, "Paste its client ID and secret here. The secret is sealed before it is stored and never shown again."),
    el("li", {}, APP_STEPS[source].approve),
  );
  const connect = {
    setup: () => el("button", { disabled: true, title: `Enter the ${name} app first` }, `Connect ${name}`),
    connect: () => el("a", { href: `/oauth/${source}/start`, class: "btn primary" }, `Connect ${name}`),
    connected: () => null,
  }[connectState(s, accounts, source)]();
  const connected = liveAccounts(accounts, source).map((a) => a.label).join(", ");
  return el("div", { class: "card" },
    el("h3", {}, name),
    app.configured ? el("div", { class: "meta" }, `App entered (client ID ${app.client_id}).`) : steps,
    connected ? el("div", { class: "meta" }, `Connected: ${connected}.`) : null,
    app.configured ? null : form,
    connect ? el("div", { class: "actions" }, connect) : null,
  );
}

function agentSeats(s) {
  const input = el("input", { type: "text", autocomplete: "off", spellcheck: "false", "aria-label": "Agent seat emails", placeholder: "firstmate@…, another-agent@…", value: s.agent_emails.join(", ") });
  const msg = el("div", { class: "meta" });
  return el("div", { class: "card" },
    el("div", { class: "meta" }, "Basecamp emails of your agents' seats, comma-separated: their items show \"your agent\", and they can never be connected here."),
    el("form", { class: "setup", onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api("settings/agents", { emails: input.value });
        if (state.view === "accounts") loadAccounts();
      } catch (err) {
        msg.textContent = err.message;
      }
    } }, input, el("button", { type: "submit" }, "Save"), msg),
  );
}

/** Terminals signed in with the onetray command-line tool: each reads only this user's new items, until revoked. */
function cliSignIns(cli) {
  const tokens = cli.tokens || [];
  const consumers = cli.consumers || [];
  const cards = tokens.map((t) => el("div", { class: "card" },
    el("h3", {}, t.label),
    el("div", { class: "meta" }, cliTokenLine(t, (iso) => formatDate(iso))),
    el("div", { class: "actions" }, el("button", { class: "danger", onclick: async () => {
      if (!confirm(`Revoke "${t.label}"? That terminal is refused from its next request and must sign in again.`)) return;
      try {
        await api(`cli/tokens/${encodeURIComponent(t.id)}/revoke`, {});
      } catch (e) {
        banner(e.message);
      }
      if (state.view === "accounts") loadAccounts();
    } }, "Revoke")),
  ));
  return [
    el("p", { class: "meta" }, "A terminal signs in with the onetray command-line tool: it shows a code to approve at ",
      el("a", { href: "/device" }, "/device"), ". Each sign-in reads only your tray's new items, read only."),
    ...(cards.length ? cards : [el("p", { class: "meta" }, "No command-line sign-ins.")]),
    ...(consumers.length ? [el("ul", { class: "meta" }, consumers.map((c) => el("li", {}, consumerLine(c, (iso) => formatDate(iso)))))] : []),
  ];
}

async function loadAccounts(generation = ++state.loadGeneration) {
  const box = $("#accounts");
  try {
    const [{ accounts }, doctor, settings, cli] = await Promise.all([api("accounts"), api("doctor"), api("settings"), api("cli")]);
    if (generation !== state.loadGeneration || state.view !== "accounts") return;
    settingsCache = settings;
    const cards = accounts.map((a) => {
      const p = a.poller || {};
      const label = { ok: "Reading", reauth: "Sign in again", error: "Read failing", disconnected: "Disconnected" }[a.status] || a.status;
      const acts = [];
      const name = SOURCE_NAME[a.source] || a.source;
      if (a.status !== "disconnected") {
        acts.push(el("button", { onclick: async () => { await act(a.id, "read"); } }, "Read now"));
        if (hasWakeWebhooks(a)) {
          acts.push(el("button", { title: "Ask Basecamp to ping onetray when something changes in each of your projects (visible to project admins)", onclick: async () => {
            if (!confirm("Register a webhook on every Basecamp project you are in, so changes reach onetray at once? Project members who can manage webhooks will see it.")) return;
            await registerWebhooks(a.id);
          } }, "Register wake webhooks"));
        }
        if (canClearImportedHistory(a)) {
          acts.push(el("button", { class: "danger", onclick: async () => {
            if (!confirm(`Clear imported history? Open items from this ${name} sign-in move to Processed. Deferred and already-processed items stay as they are. The next sync brings back only what is unread now.`)) return;
            const result = await act(a.id, "clear-imported-history");
            if (result) alert(`${result.cleared} open item(s) cleared. Current unread items will return on the next sync.`);
          } }, "Clear imported history"));
        }
      }
      if (SOURCES.includes(a.source)) {
        acts.push(el("a", { href: `/oauth/${a.source}/start`, class: a.status === "reauth" ? "btn primary" : "btn" }, a.status === "disconnected" ? "Connect again" : "Sign in again"));
      }
      if (a.status !== "disconnected") {
        acts.push(el("button", { class: "danger", onclick: async () => {
          if (!confirm(`Disconnect? onetray forgets the sign-in and stops reading; items and history stay. Revoke the grant at ${REVOKE_AT[a.source] || `${name}'s settings`} too.`)) return;
          await act(a.id, "disconnect");
        } }, "Disconnect"));
      }
      return el("div", { class: "card" },
        el("h3", {}, `${SOURCE_NAME[a.source] || a.source}: ${a.label}`),
        el("div", {}, el("span", { class: `status ${a.status}` }, label), a.identity_email ? ` · signed in as ${a.identity_email}` : ""),
        el("div", { class: "meta" },
          `Last good read: ${a.last_ok_at ? formatDate(a.last_ok_at) : "never"}`,
          p.nextReadAt ? ` · next read ${formatDate(p.nextReadAt, fmtTime)}` : "",
          p.webhooks ? ` · ${p.webhooks} wake webhook(s)` : "",
          a.status_detail ? el("div", {}, a.status_detail) : null,
          (p.notes || []).length ? el("div", {}, p.notes.join("; ")) : null,
        ),
        el("div", { class: "actions" }, acts),
      );
    });
    const c = doctor.config;
    const checks = [
      [c.access && c.owner_email, "Cloudflare Access verifies the owner"],
      [c.token_key, "Token key set (tokens and app secrets are sealed at rest)"],
      [c.basecamp_app, "Basecamp app entered"],
      [c.github_app, "GitHub app entered (optional)"],
      [c.agent_emails > 0, `Agent seats named (${c.agent_emails}; optional): labelled "your agent", never connectable`],
    ];
    box.replaceChildren(
      el("h2", {}, "Accounts"),
      ...cards,
      ...SOURCES.map((source) => appSetup(source, accounts)),
      el("h2", {}, "Agent seats"),
      agentSeats(settingsCache),
      el("h2", {}, "Command-line sign-ins"),
      ...cliSignIns(cli),
      el("h2", {}, "Status"),
      el("ul", { class: "checks" }, checks.map(([ok, text]) => el("li", { class: ok ? "yes" : "" }, text))),
      el("p", { class: "meta" }, `Items: ${doctor.counts.open} open, ${doctor.counts.deferred} deferred, ${doctor.counts.processed} processed.`),
    );
    banner(null);
  } catch (e) {
    if (generation === state.loadGeneration) banner(e.message);
  }
}

async function registerWebhooks(id) {
  let added = 0;
  for (;;) {
    try {
      const r = await api(`accounts/${encodeURIComponent(id)}/webhooks`, {});
      added += r.added;
      const completed = r.added + r.present + r.refused;
      banner(`Registering wake webhooks… ${completed} project(s) checked${r.left ? `, at least ${r.left} left` : ""}.`);
      if (r.left === 0) {
        banner(null);
        alert(`Webhooks: ${completed} project(s) checked, ${added} added; ${r.refused} project(s) can only be polled.`);
        if (state.view === "accounts") loadAccounts();
        return;
      }
      if (r.added === 0 && r.newlyRefused === 0) {
        banner(`${r.left} project(s) left without a wake webhook; polling covers them.`);
        return;
      }
    } catch (e) {
      banner(`Webhook registration stopped: ${e.message}`);
      return;
    }
  }
}

async function act(id, what) {
  try {
    const r = await api(`accounts/${encodeURIComponent(id)}/${what}`, {});
    setTimeout(() => { if (state.view === "accounts") loadAccounts(); }, what === "read" ? 3000 : 0);
    return r;
  } catch (e) {
    banner(e.message);
    return null;
  }
}

// ---- routing -----------------------------------------------------------------------------------
const ROUTES = { "/": "open", "/deferred": "deferred", "/processed": "processed", "/accounts": "accounts" };
function route() {
  state.view = ROUTES[location.pathname] || "open";
  state.items = [];
  state.hasMore = false;
  state.offset = 0;
  state.open.clear();
  state.menu = null;
  state.sel = 0;
  for (const a of document.querySelectorAll("[data-view]")) {
    if (a.dataset.view === state.view) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const accounts = state.view === "accounts";
  $("#accounts").hidden = !accounts;
  $("#list").hidden = accounts;
  $("#tools").hidden = accounts;
  $("#empty").hidden = true;
  render();
  load();
}
document.addEventListener("click", (e) => {
  const a = e.target.closest("a[data-nav]");
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  if (a.getAttribute("href") !== location.pathname) history.pushState(null, "", a.getAttribute("href"));
  route();
});
window.addEventListener("popstate", route);

$("#source").addEventListener("change", () => load());
$("#help-btn").addEventListener("click", () => $("#help").showModal());

// ---- keyboard ----------------------------------------------------------------------------------
function go(path) {
  history.pushState(null, "", path);
  route();
}
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector("dialog[open]")) return;
  const target = e.target instanceof Element ? e.target : null;
  const interactive = target?.closest('a[href],button,input,select,textarea,[contenteditable]:not([contenteditable="false"])');
  if (interactive) {
    if (e.key === "Escape" && /^(INPUT|SELECT|TEXTAREA)$/.test(interactive.tagName)) interactive.blur();
    return;
  }
  const it = state.items[state.sel];
  const processed = state.view === "processed";
  switch (e.key) {
    case "j": select(state.sel + 1, true); break;
    case "k": select(state.sel - 1, true); break;
    case "Enter": if (!it) return; toggle(it.id); break;
    case "o": if (!it?.url) return; openItem(it); break;
    case "d": if (!it || processed) return; doneItem(it); break;
    case "s": if (!it || processed) return; deferTo(it, tomorrowNine()); break;
    case "x": if (!it || processed) return; dropItem(it); break;
    case "m": if (!it || processed) return; muteItem(it, "thread"); break;
    case "u": if (!it || state.view === "open") return; verb(it, "undo"); break;
    case "1": go("/"); break;
    case "2": go("/deferred"); break;
    case "3": go("/processed"); break;
    case "?": $("#help").showModal(); break;
    default: return;
  }
  e.preventDefault();
});

// Fresh items without a reload: every 30 seconds while the page is visible and nothing is expanded.
// Never on the accounts page: reloading it rebuilds its forms and would wipe a half-entered Client ID or secret.
const autoRefresh = () => document.visibilityState === "visible" && state.open.size === 0 && state.view !== "accounts";
setInterval(() => {
  if (autoRefresh()) load();
}, 30000);
document.addEventListener("visibilitychange", () => {
  if (autoRefresh()) load();
});

route();
