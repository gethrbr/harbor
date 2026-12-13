/**
 * Unsent words in the box, kept per chat on this computer (localStorage), so
 * switching chats and coming back finds them where they were.
 *
 * With "Keep chat drafts" off (Settings, Chats) they are held only while the
 * app is open: switching chats still finds them, a restart does not.
 */
import { keepDrafts } from "./chat-prefs";

const PREFIX = "harbor.threads.draft.";
/** The longest draft kept, in characters. */
export const MAX_DRAFT = 20_000;

/** Drafts held for this run of the app only, while keeping them is off. */
const held = new Map<string, string>();

/** The words left in this chat's box, or "". */
export function readDraft(key: string | null): string {
  if (!key || typeof window === "undefined") return "";
  if (!keepDrafts()) return held.get(key) ?? "";
  try {
    return window.localStorage.getItem(PREFIX + key) ?? "";
  } catch {
    return "";
  }
}

/** Keep the box's words; empty words forget the draft. */
export function writeDraft(key: string | null, text: string): void {
  if (!key || typeof window === "undefined") return;
  if (!keepDrafts()) {
    if (text.trim() === "") held.delete(key);
    else held.set(key, text.slice(0, MAX_DRAFT));
    return;
  }
  try {
    if (text.trim() === "") window.localStorage.removeItem(PREFIX + key);
    else window.localStorage.setItem(PREFIX + key, text.slice(0, MAX_DRAFT));
  } catch {
    // Storage full or blocked: the words stay in the box, unkept.
  }
}

/** Forget every kept draft on this computer: "Keep chat drafts" was turned off. */
export function forgetKeptDrafts(): void {
  if (typeof window === "undefined") return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key?.startsWith(PREFIX)) keys.push(key);
    }
    for (const key of keys) {
      held.set(
        key.slice(PREFIX.length),
        window.localStorage.getItem(key) ?? "",
      );
      window.localStorage.removeItem(key);
    }
  } catch {
    // Storage blocked: nothing was kept to forget.
  }
}
