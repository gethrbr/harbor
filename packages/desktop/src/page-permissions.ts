// What the app's page may ask Electron for. Notifications: the Threads page
// says when an agent finishes while Harbor is in the background, and a click on
// one brings Harbor forward on that chat. Clipboard writes: every Copy button
// (a reply, a code block, a rule) puts words on the clipboard, and refused it
// did nothing at all. Camera, microphone, location, clipboard reads and the
// rest stay refused.

const ALLOWED: ReadonlySet<string> = new Set(['notifications', 'clipboard-sanitized-write']);

/** True when the page may have this permission. */
export function pageMayHave(permission: string): boolean {
  return ALLOWED.has(permission);
}
