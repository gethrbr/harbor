/**
 * What a failed desktop-app call says to the person. A page reloaded after an
 * update can be newer than the app's main process, which then has no handler
 * for a new call; Electron's own line ("Error invoking remote method
 * 'harbor:hide-project': Error: No handler registered for ...") never reaches
 * a toast. The desktop preload makes the same translation (`bridge.ts`); this
 * covers a preload from before it.
 */

/** The way out when the page is newer than the running Harbor app. */
export const RESTART_HARBOR =
  "Restart Harbor to get this. It was added in this update.";

/** A desktop-app error as plain words: the restart line, or the message without Electron's prefix. */
export function plainIpcText(message: string): string {
  if (/No handler registered for/.test(message)) return RESTART_HARBOR;
  return message.replace(
    /^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)?/,
    "",
  );
}
