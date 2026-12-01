/**
 * The key the local edition's session cookie is bound to (backend
 * `lib/auth/local-session.ts`). A cookie is not bound to a port, so a server on
 * another local port receives it too; it cannot use it without this key.
 *
 * The sign-in redirect hands the key over in the URL fragment, which the
 * browser sends to no server. The page keeps it in its own origin's storage,
 * which a page on another port cannot read, and sends it with every API call.
 */
const STORAGE_NAME = "harbor.localSessionKey";
const FRAGMENT = /(?:^#|&)harbor-session-key=([A-Za-z0-9_-]+)/;

/** Takes a key the sign-in redirect left in the URL, then returns the kept one. */
export function takeLocalSessionKey(
  win: Window | undefined = globalThis.window,
): string | null {
  if (!win) return null;
  try {
    const match = FRAGMENT.exec(win.location.hash);
    if (match) {
      win.localStorage.setItem(STORAGE_NAME, match[1]);
      // Out of the address bar, so it is not bookmarked or shared.
      win.history.replaceState(
        win.history.state,
        "",
        `${win.location.pathname}${win.location.search}`,
      );
    }
    return win.localStorage.getItem(STORAGE_NAME);
  } catch {
    // Storage refused (a locked-down profile): the session cannot be used.
    return null;
  }
}

/** Signing out forgets the key with the cookie. */
export function forgetLocalSessionKey(
  win: Window | undefined = globalThis.window,
): void {
  try {
    win?.localStorage.removeItem(STORAGE_NAME);
  } catch {
    // Nothing kept, nothing to forget.
  }
}
