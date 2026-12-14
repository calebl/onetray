// What the Accounts page offers for connecting Basecamp. Pure, so it is tested without a page.

/** The Basecamp sign-ins onetray still holds (anything not disconnected), as /api/accounts lists them. */
export function liveBasecamp(accounts) {
  return (accounts || []).filter((a) => a.source === "basecamp" && a.status !== "disconnected");
}

/**
 * The Basecamp card's main action:
 * - "setup": the app is not entered yet, so Connect is shown disabled;
 * - "connect": the app is entered and nothing is connected, so Connect is the main prompt;
 * - "connected": a sign-in is held; its own card above offers Sign in again and Disconnect, so no Connect.
 * A disconnected sign-in's card offers "Connect again"; while no sign-in is held, Connect is shown too.
 */
export function basecampConnectState(settings, accounts) {
  if (!settings?.basecamp?.configured) return "setup";
  return liveBasecamp(accounts).length ? "connected" : "connect";
}

export function canClearImportedHistory(account) {
  return account?.source === "basecamp" && account.status !== "reauth" && account.status !== "disconnected" && !!account.poller?.connected && !account.poller.halted;
}
