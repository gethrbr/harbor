/**
 * An approval card waiting on you while Harbor is in the background: a
 * system notification titled with the chat's name ("Waiting for your OK to
 * run: npm test"), and the app's dock badge counting the chats waiting on you.
 * Clicking the notification brings Harbor forward on that chat, scrolled to
 * the card.
 *
 * It listens to the run events on its own, from the first time the Threads
 * page opens until the app closes, so a card that comes while you are on
 * another page still counts. Each card tells you once: a page that rejoins
 * its run hears the card again and stays quiet. An ask Harbor answered
 * itself (a remembered grant, `approval-auto`) never comes as a card, so it
 * says nothing. The badge needs the desktop app's
 * `setBadgeCount`; an older app simply shows none.
 */
import { notifyOnApproval } from "./chat-prefs";
import {
  agentName,
  type ApprovalAsk,
  threadsBridge,
  type ThreadRunEvent,
} from "./model";
import {
  nameChatsInNotices,
  type NoticeChat,
  noticeChat,
  notifyInBackground,
  openThreadFromNotice,
  resetNoticeChatsForTests,
} from "./run-notice";

const VERBS: Record<ApprovalAsk["action"], string> = {
  run: "run",
  edit: "edit",
  write: "write",
  fetch: "open",
  use: "use",
};

/** The longest detail a notification carries; the card has the rest. */
const DETAIL_LIMIT = 90;

/**
 * What the notification says for one card: the chat's name, and what the
 * agent wants to do. `chat` is null when the page does not know the chat yet.
 */
export function approvalNotice(
  chat: NoticeChat | null,
  ask: Pick<ApprovalAsk, "action" | "detail">,
): { title: string; body: string } {
  const title = chat?.title || (chat ? agentName(chat.vendor) : "Your agent");
  const detail = ask.detail.replace(/\s+/g, " ").trim();
  const short =
    detail.length <= DETAIL_LIMIT
      ? detail
      : `${detail.slice(0, DETAIL_LIMIT - 3).trimEnd()}...`;
  const asks = `Waiting for your OK to ${VERBS[ask.action]}`;
  return { title, body: short === "" ? asks : `${asks}: ${short}` };
}

/** The cards waiting, by chat: approval id to the run it belongs to. */
export type WaitingCards = ReadonlyMap<string, ReadonlyMap<string, string>>;

/**
 * The waiting cards after one run event: a card adds itself (a new run in
 * the chat drops the last run's), an answer takes it out, a run's end takes
 * its cards with it. The same object back when nothing changed.
 */
export function nextWaiting(
  waiting: WaitingCards,
  event: ThreadRunEvent,
): WaitingCards {
  const cards = waiting.get(event.threadId);
  if (event.kind === "approval") {
    const kept = new Map(
      [...(cards ?? new Map<string, string>())].filter(
        ([, runId]) => runId === event.runId,
      ),
    );
    kept.set(event.approval.approvalId, event.runId);
    return new Map(waiting).set(event.threadId, kept);
  }
  if (!cards) return waiting;
  let left: Map<string, string> | null = null;
  if (event.kind === "approval-done" && cards.has(event.approvalId)) {
    left = new Map(cards);
    left.delete(event.approvalId);
  } else if (event.kind === "done") {
    const others = [...cards].filter(([, runId]) => runId !== event.runId);
    if (others.length !== cards.size) left = new Map(others);
  }
  if (left === null) return waiting;
  const next = new Map(waiting);
  if (left.size === 0) next.delete(event.threadId);
  else next.set(event.threadId, left);
  return next;
}

/** How many chats have a card waiting on you. */
export function waitingCount(waiting: WaitingCards): number {
  let count = 0;
  for (const cards of waiting.values()) if (cards.size > 0) count += 1;
  return count;
}

/**
 * After a click on the notification: once the chat has drawn its cards,
 * scroll them to the middle. Gives up after about two seconds.
 */
export function scrollToApprovals(threadId: string, frames = 120): void {
  const find = (): HTMLElement | null =>
    document.querySelector<HTMLElement>(
      `[data-approvals="${CSS.escape(threadId)}"]`,
    );
  const tryNow = (left: number): void => {
    const cards = find();
    if (cards && cards.childElementCount > 0) {
      cards.scrollIntoView({ block: "center" });
      return;
    }
    if (left > 0) requestAnimationFrame(() => tryNow(left - 1));
  };
  tryNow(frames);
}

let waiting: WaitingCards = new Map();
let listening = false;
/** The cards already told about, newest last; replays of them stay quiet. */
let told: string[] = [];
/** How many card ids {@link told} keeps; far more than ever wait at once. */
const TOLD_LIMIT = 200;

/** True the first time a card is seen, false for a replay of it. */
function firstTelling(approvalId: string): boolean {
  if (told.includes(approvalId)) return false;
  told = [...told.slice(-(TOLD_LIMIT - 1)), approvalId];
  return true;
}

function setBadge(count: number): void {
  try {
    threadsBridge()?.setBadgeCount?.(count);
  } catch {
    // An app without a badge: the list still says "Needs you".
  }
}

/** One run event, as the notification and the badge read it. */
export function onApprovalNoticeEvent(event: ThreadRunEvent): void {
  const before = waitingCount(waiting);
  waiting = nextWaiting(waiting, event);
  const after = waitingCount(waiting);
  if (after !== before) setBadge(after);
  // The badge still counts with the notification off (Settings, Chats).
  if (event.kind !== "approval") return;
  if (!firstTelling(event.approval.approvalId) || !notifyOnApproval()) return;
  const threadId = event.threadId;
  notifyInBackground(
    `harbor-approval-${threadId}`,
    approvalNotice(noticeChat(threadId), event.approval),
    () => {
      openThreadFromNotice(threadId);
      scrollToApprovals(threadId);
    },
  );
}

/**
 * Starts listening, once for the app's life. `lookup` names a chat (its
 * title and agent) from the page's list, for these notifications and the
 * one a finished run shows; the newest one given is used.
 */
export function watchApprovalNotices(
  lookup: (threadId: string) => NoticeChat | null,
): void {
  nameChatsInNotices(lookup);
  if (listening) return;
  const listen = threadsBridge()?.onThreadEvent;
  if (!listen) return;
  listening = true;
  listen(onApprovalNoticeEvent);
}

/** Forget everything; tests start each case clean. */
export function resetApprovalNoticesForTests(): void {
  waiting = new Map();
  listening = false;
  told = [];
  resetNoticeChatsForTests();
}
