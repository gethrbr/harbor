/**
 * A system notification when an agent finishes (or fails) while Harbor is not
 * the window you are in, so a long run can be left alone. It is titled with
 * the chat's name and says what happened in a word or two; clicking it brings
 * Harbor forward on that chat. A run you stopped yourself says nothing, and
 * by default nothing shows while a Harbor window is on screen: the chat
 * already shows it. Settings, Chats, Notifications turns each kind on or off,
 * adds a sound, and picks when they show (`NotifyWhen`).
 */
import {
  type NotifyWhen,
  noticeStyle,
  notifyOnError,
  notifyOnFinish,
} from "./chat-prefs";
import { agentName } from "./model";

/** Asks the Threads page to open a chat: `detail` is its id. */
export const OPEN_THREAD_EVENT = "harbor:threads:open";

/** How a notification names a chat: the title the list shows, and its agent. */
export interface NoticeChat {
  title: string;
  vendor: string;
}

let chatOf: (threadId: string) => NoticeChat | null = () => null;

/** Lets the Threads page name its chats in notifications; the newest lookup given is used. */
export function nameChatsInNotices(
  lookup: (threadId: string) => NoticeChat | null,
): void {
  chatOf = lookup;
}

/** The chat as the page lists it, or null when the page does not know it (yet). */
export function noticeChat(threadId: string): NoticeChat | null {
  return chatOf(threadId);
}

/** Forget the page's lookup; tests start each case clean. */
export function resetNoticeChatsForTests(): void {
  chatOf = () => null;
}

/** The words the agent was answering, short enough for a notification. */
function shortPrompt(prompt: string): string {
  const words = prompt
    .replace(/\[Image #\d+\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return words.length <= 80 ? words : `${words.slice(0, 79).trimEnd()}...`;
}

export interface RunEnd {
  vendor: string;
  prompt: string;
  /** Null when it finished; the app's words for why it did not. */
  error: string | null;
}

/**
 * What the notification says, or null when there is nothing to tell. The
 * title is the chat's name; a chat the list does not have yet (a new one)
 * goes by the words it was asked, else by its agent.
 */
export function runNotice(
  end: RunEnd,
  chatTitle: string | null = null,
): { title: string; body: string } | null {
  if (end.error === "Stopped.") return null;
  const title = chatTitle || shortPrompt(end.prompt) || agentName(end.vendor);
  return {
    title,
    body: end.error === null ? "Finished" : "Stopped with an error",
  };
}

/**
 * Whether Harbor's window keeps a notification quiet. `document.hidden` is
 * true when the window is minimised, hidden, on another desktop, or (macOS)
 * fully covered by other windows.
 */
export function windowKeepsQuiet(when: NotifyWhen): boolean {
  if (when === "always") return false;
  if (when === "away") return document.hasFocus();
  return !document.hidden;
}

/**
 * Shows a system notification unless Harbor's window already shows it: by
 * default nothing while a Harbor window is on screen (Settings picks).
 * Silent unless Settings turns the sound on. `onClick` runs after Harbor
 * comes forward.
 * The first one asks for permission; a no (or a plain browser tab with no
 * prompt) leaves it to the page.
 */
export function notifyInBackground(
  tag: string,
  notice: { title: string; body: string },
  onClick: () => void,
): void {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return;
  }
  const style = noticeStyle();
  if (windowKeepsQuiet(style.when)) return;
  const show = (): void => {
    const shown = new Notification(notice.title, {
      body: notice.body,
      tag,
      silent: !style.sound,
    });
    shown.onclick = () => {
      window.focus();
      onClick();
      shown.close();
    };
  };
  if (Notification.permission === "granted") {
    show();
    return;
  }
  if (Notification.permission === "denied") return;
  void Notification.requestPermission().then(
    (answer) => {
      if (answer === "granted") show();
    },
    // No permission prompt here (a plain browser tab): the chat still shows it.
    () => undefined,
  );
}

/** Asks the Threads page to open the chat `threadId`. */
export function openThreadFromNotice(threadId: string): void {
  window.dispatchEvent(
    new CustomEvent(OPEN_THREAD_EVENT, { detail: threadId }),
  );
}

/** Tells you a run ended in `threadId`, when Harbor is not in front. */
export function noticeRunEnd(threadId: string, end: RunEnd): void {
  const notice = runNotice(end, noticeChat(threadId)?.title ?? null);
  if (!notice) return;
  if (!(end.error === null ? notifyOnFinish() : notifyOnError())) return;
  notifyInBackground(`harbor-thread-${threadId}`, notice, () =>
    openThreadFromNotice(threadId),
  );
}
