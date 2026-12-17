/**
 * The Accounts page's Basecamp card: once a sign-in is connected, "Connect Basecamp" is no longer offered as if
 * nothing were connected; the connected account's own card carries Sign in again and Disconnect.
 */
import { describe, expect, it } from "vitest";
import {
  basecampConnectState,
  canClearImportedHistory,
  cliTokenLine,
  connectState,
  consumerLine,
  hasWakeWebhooks,
  liveAccounts,
  liveBasecamp,
} from "../public/accounts-view.js";

const configured = { basecamp: { configured: true } };
const account = (status: string, source = "basecamp") => ({ id: `owner~${source}-1`, source, status, label: "Honcho Design" });

describe("the Basecamp connect action", () => {
  it("is disabled until the Basecamp app is entered", () => {
    expect(basecampConnectState({ basecamp: { configured: false } }, [])).toBe("setup");
  });

  it("is the main prompt while nothing is connected", () => {
    expect(basecampConnectState(configured, [])).toBe("connect");
    expect(basecampConnectState(configured, [account("disconnected")])).toBe("connect");
  });

  it("is not offered once a Basecamp sign-in is held, whatever its read status", () => {
    for (const status of ["ok", "error", "reauth"]) expect(basecampConnectState(configured, [account(status)])).toBe("connected");
  });

  it("counts only Basecamp sign-ins that are not disconnected", () => {
    expect(liveBasecamp([account("ok"), account("disconnected"), account("ok", "github")]).map((a: { status: string }) => a.status)).toEqual(["ok"]);
    expect(basecampConnectState(configured, [account("ok", "github")])).toBe("connect");
  });

  it("offers imported-history clearing only while the account is connected and polling", () => {
    const polling = { ...account("ok"), poller: { connected: true, halted: null } };
    expect(canClearImportedHistory(polling)).toBe(true);
    expect(canClearImportedHistory({ ...polling, status: "error" })).toBe(true);
    expect(canClearImportedHistory({ ...polling, status: "reauth", poller: { connected: true, halted: "sign in again" } })).toBe(false);
    expect(canClearImportedHistory({ ...polling, poller: { connected: false, halted: null } })).toBe(false);
    expect(canClearImportedHistory({ ...polling, status: "disconnected" })).toBe(false);
    expect(canClearImportedHistory({ ...polling, source: "github" })).toBe(true);
    expect(canClearImportedHistory({ ...polling, source: "slack" })).toBe(false);
  });
});

describe("the GitHub card", () => {
  const github = { basecamp: { configured: true }, github: { configured: true } };

  it("has its own connect action, independent of Basecamp's", () => {
    expect(connectState({ basecamp: { configured: true } }, [], "github")).toBe("setup");
    expect(connectState(github, [account("ok")], "github")).toBe("connect");
    expect(connectState(github, [account("ok", "github")], "github")).toBe("connected");
    expect(connectState(github, [account("ok", "github")], "basecamp")).toBe("connect");
    expect(liveAccounts([account("ok", "github"), account("disconnected", "github"), account("ok")], "github")).toHaveLength(1);
  });

  it("offers wake webhooks only on Basecamp accounts", () => {
    expect(hasWakeWebhooks(account("ok"))).toBe(true);
    expect(hasWakeWebhooks(account("ok", "github"))).toBe(false);
    expect(hasWakeWebhooks(account("disconnected"))).toBe(false);
  });
});

describe("command-line sign-ins", () => {
  const when = (iso: string) => `<${iso}>`;

  it("describes a sign-in: when it was made, when it was last used, and that it reads only", () => {
    const token = { id: "tok_1", label: "laptop", scopes: "read", created_at: "c", last_used_at: "u", refresh_expires_at: "e" };
    expect(cliTokenLine(token, when)).toBe("Signed in <c> · last used <u> · ends if unused until <e> · read only");
    expect(cliTokenLine({ ...token, last_used_at: null, refresh_expires_at: null }, when)).toBe("Signed in <c> · never used · read only");
  });

  it("describes a consumer's progress through the stream", () => {
    expect(consumerLine({ name: "main", acked_through: 42, waiting: 1, last_seen_at: "s" }, when)).toBe("main: acknowledged through #42 · 1 event waiting · last seen <s>");
    expect(consumerLine({ name: "main", acked_through: 42, waiting: 0, last_seen_at: "s" }, when)).toBe("main: acknowledged through #42 · 0 events waiting · last seen <s>");
  });
});
