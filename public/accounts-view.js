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

/** One command-line sign-in's details line, as /api/cli lists it. `when` formats an ISO time. */
export function cliTokenLine(token, when) {
  const scopes = (token.scopes || "").split(" ").filter(Boolean);
  return [
    `Signed in ${when(token.created_at)}`,
    token.last_used_at ? `last used ${when(token.last_used_at)}` : "never used",
    ...(token.refresh_expires_at ? [`ends if unused until ${when(token.refresh_expires_at)}`] : []),
    scopes.length === 1 && scopes[0] === "read" ? "read only" : `scopes: ${scopes.join(", ") || "none"}`,
  ].join(" · ");
}

/** One consumer's progress through the stream: how far it acknowledged, what waits, when it was last seen. */
export function consumerLine(consumer, when) {
  const waiting = consumer.waiting === 1 ? "1 event waiting" : `${consumer.waiting} events waiting`;
  return `${consumer.name}: acknowledged through #${consumer.acked_through} · ${waiting} · last seen ${when(consumer.last_seen_at)}`;
}

export function canClearImportedHistory(account) {
  return account?.source === "basecamp" && account.status !== "reauth" && account.status !== "disconnected" && !!account.poller?.connected && !account.poller.halted;
}
