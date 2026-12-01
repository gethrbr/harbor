import { signOutForgettingAccount } from "@/lib/providers/query-client";

import { signOutLocalSession } from "./local-session";
import { forgetLocalSessionKey } from "./session-key";

/**
 * Clears the cookie and the session key, then reloads at `/`, which shows the "run `harbor ui`"
 * page: a full reload is what drops the signed-out person's data from memory,
 * as the plug's own sign-out does. The `redirectUrl` callers pass is the plug's
 * `/sign-in`, which the local build has no route for. Allowlisted in
 * `.eslintrc.json` for the reload rule.
 */
export async function localSignOut(): Promise<void> {
  await signOutLocalSession();
  forgetLocalSessionKey();
  window.location.assign("/");
}

/**
 * Log out in the local edition, as the account menu does: the cached account
 * is forgotten first, then the cookie, so core code
 * calls it without naming the identity provider.
 */
export async function signOutLocally(): Promise<void> {
  await signOutForgettingAccount(localSignOut, "/");
}
