/**
 * The Accounts page's Basecamp card: once a sign-in is connected, "Connect Basecamp" is no longer offered as if
 * nothing were connected; the connected account's own card carries Sign in again and Disconnect.
 */
import { describe, expect, it } from "vitest";
import { basecampConnectState, liveBasecamp } from "../public/accounts-view.js";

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
});
