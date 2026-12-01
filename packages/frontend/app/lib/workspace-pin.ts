/**
 * Which workspace this tab is in.
 *
 * `preferences.lastWorkspaceId` is shared by every client, so the pin is kept
 * per-tab in `sessionStorage` and never written to the server. The preference
 * only decides where a new tab starts.
 *
 * A pin naming a workspace the user has left is ignored and the caller falls
 * through to the preference.
 */

const PIN_KEY = "harbor.activeWorkspaceId";

/** Read this tab's pinned workspace id, or null. Never throws. */
export function readPinnedWorkspaceId(): string | null {
  try {
    const value = sessionStorage.getItem(PIN_KEY);
    return value && value.length > 0 ? value : null;
  } catch {
    // Private mode / storage disabled. The preference still resolves the
    // workspace, so the app degrades to using the preference.
    return null;
  }
}

/**
 * Pin a workspace to this tab.
 *
 * Call it from every deliberate move - the switcher, workspace creation - and
 * from the loader once a workspace has resolved, so a tab that was opened
 * before this existed adopts the one it is already showing.
 */
export function pinWorkspaceId(workspaceId: string | null | undefined): void {
  if (!workspaceId) return;
  try {
    sessionStorage.setItem(PIN_KEY, workspaceId);
  } catch {
    /* see readPinnedWorkspaceId */
  }
}
