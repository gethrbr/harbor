/**
 * The approval cards waiting on you, by chat. The desktop app sends a card
 * (`approval`) when the agent wants to do something that needs your OK, and
 * says when it is settled (`approval-done`): by you, by "Allow for this chat",
 * or by the clock. A run's end clears whatever it still had waiting.
 *
 * It listens to the same run events as the live answer, on its own, so a
 * chat you are not looking at still shows "Needs you" in the list.
 *
 * A no with a reason is kept too (`useDenials`): the chat offers to make that
 * reason a rule, until the person acts on it or sends the chat's next message.
 *
 * So are the asks Harbor answered itself (`approval-auto`, `useAutoAnswers`):
 * each is one quiet line in the chat until its next message, and the chat's
 * running count (`useAutoAnswerCount`) stays for the app's life, for a meter.
 */
import { useMemo, useSyncExternalStore } from "react";

import {
  type ApprovalAsk,
  type ApprovalAuto,
  type ApprovalDecision,
  threadsBridge,
  type ThreadRunEvent,
} from "./model";

/** An ask Harbor answered in a chat, and whether you said "ask next time" since. */
export interface AutoAnswer {
  runId: string;
  threadId: string;
  auto: ApprovalAuto;
  /** You took the grant back: the same call asks you next time. */
  forgotten: boolean;
}

/** One card, with the run it belongs to. */
export interface PendingApproval {
  runId: string;
  threadId: string;
  ask: ApprovalAsk;
}

/** A card you said no to, with the reason you typed. */
export interface Denial {
  runId: string;
  threadId: string;
  ask: ApprovalAsk;
  reason: string;
}

const EMPTY: readonly PendingApproval[] = [];
const NO_DENIALS: readonly Denial[] = [];
/** The most denials one chat keeps offering at once; older ones leave. */
export const MAX_DENIALS = 3;

let pending = new Map<string, readonly PendingApproval[]>();
let denials = new Map<string, readonly Denial[]>();
let autos = new Map<string, readonly AutoAnswer[]>();
/** Asks Harbor answered per chat, as the app counts them. */
let autoCounts = new Map<string, number>();
const NO_AUTOS: readonly AutoAnswer[] = [];
const watchers = new Set<() => void>();
let version = 0;
let unlisten: (() => void) | null = null;

function changed(): void {
  version += 1;
  for (const watcher of watchers) watcher();
}

function set(threadId: string, cards: readonly PendingApproval[]): void {
  const next = new Map(pending);
  if (cards.length === 0) next.delete(threadId);
  else next.set(threadId, cards);
  pending = next;
  changed();
}

function setDenials(threadId: string, list: readonly Denial[]): void {
  const next = new Map(denials);
  if (list.length === 0) next.delete(threadId);
  else next.set(threadId, list);
  denials = next;
  changed();
}

/** Stop offering a rule for one no: it was saved, or put aside. */
export function dropDenial(threadId: string, approvalId: string): void {
  const list = denials.get(threadId);
  if (!list?.some((denial) => denial.ask.approvalId === approvalId)) return;
  setDenials(
    threadId,
    list.filter((denial) => denial.ask.approvalId !== approvalId),
  );
}

function without(threadId: string, approvalId: string): void {
  const cards = pending.get(threadId);
  if (!cards?.some((card) => card.ask.approvalId === approvalId)) return;
  set(
    threadId,
    cards.filter((card) => card.ask.approvalId !== approvalId),
  );
}

function setAutos(threadId: string, list: readonly AutoAnswer[]): void {
  const next = new Map(autos);
  if (list.length === 0) next.delete(threadId);
  else next.set(threadId, list);
  autos = next;
  changed();
}

/** One run event, as the cards read it. */
export function onApprovalEvent(event: ThreadRunEvent): void {
  // The chat's next run: the offers from the last one have had their moment.
  const offered = denials.get(event.threadId);
  if (offered?.some((denial) => denial.runId !== event.runId)) {
    setDenials(
      event.threadId,
      offered.filter((denial) => denial.runId === event.runId),
    );
  }
  // And so have the last run's "Harbor allowed" lines (the count stays).
  const answered = autos.get(event.threadId);
  if (answered?.some((each) => each.runId !== event.runId)) {
    setAutos(
      event.threadId,
      answered.filter((each) => each.runId === event.runId),
    );
  }
  if (event.kind === "approval-auto") {
    // A page that rejoins its run hears the run's events again: each line shows once.
    const known = autos.get(event.threadId) ?? NO_AUTOS;
    if (known.some((each) => each.auto.autoId === event.auto.autoId)) return;
    // The app counts: its number holds across a page reload.
    autoCounts = new Map(autoCounts).set(event.threadId, event.auto.count);
    setAutos(event.threadId, [
      ...(autos.get(event.threadId) ?? NO_AUTOS),
      {
        runId: event.runId,
        threadId: event.threadId,
        auto: event.auto,
        forgotten: false,
      },
    ]);
    return;
  }
  if (event.kind === "approval") {
    const cards = pending.get(event.threadId) ?? EMPTY;
    // A new run in the chat: the last one's cards are long gone.
    const kept = cards.filter((card) => card.runId === event.runId);
    if (
      kept.some((card) => card.ask.approvalId === event.approval.approvalId)
    ) {
      return;
    }
    set(event.threadId, [
      ...kept,
      { runId: event.runId, threadId: event.threadId, ask: event.approval },
    ]);
    return;
  }
  if (event.kind === "approval-done") {
    without(event.threadId, event.approvalId);
    return;
  }
  if (event.kind === "done") {
    const cards = pending.get(event.threadId);
    if (cards?.some((card) => card.runId === event.runId)) {
      set(
        event.threadId,
        cards.filter((card) => card.runId !== event.runId),
      );
    }
  }
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  if (!unlisten) {
    const listen = threadsBridge()?.onThreadEvent;
    if (listen) unlisten = listen(onApprovalEvent);
  }
  return () => {
    watchers.delete(watcher);
  };
}

const snapshot = (): number => version;

/** The cards waiting in one chat, oldest first. */
export function usePendingApprovals(
  threadId: string | null,
): readonly PendingApproval[] {
  useSyncExternalStore(watch, snapshot, () => 0);
  return threadId ? (pending.get(threadId) ?? EMPTY) : EMPTY;
}

/** The noes with a reason in one chat, oldest first: each offers to become a rule. */
export function useDenials(threadId: string | null): readonly Denial[] {
  useSyncExternalStore(watch, snapshot, () => 0);
  return threadId ? (denials.get(threadId) ?? NO_DENIALS) : NO_DENIALS;
}

/** The asks Harbor answered in one chat's latest run, oldest first: each a quiet line. */
export function useAutoAnswers(threadId: string | null): readonly AutoAnswer[] {
  useSyncExternalStore(watch, snapshot, () => 0);
  return threadId ? (autos.get(threadId) ?? NO_AUTOS) : NO_AUTOS;
}

/**
 * How many asks Harbor has answered for you in one chat since the app
 * started: the number a meter reads. 0 for a chat with none.
 */
export function autoAnswerCount(threadId: string): number {
  return autoCounts.get(threadId) ?? 0;
}

/** {@link autoAnswerCount}, kept current in a component. */
export function useAutoAnswerCount(threadId: string | null): number {
  useSyncExternalStore(watch, snapshot, () => 0);
  return threadId ? autoAnswerCount(threadId) : 0;
}

/**
 * "Ask next time": forget the chat's grant behind a "Harbor allowed" line, so
 * the same call asks you again. True when the app no longer holds it (it let
 * it go now, or had already: a restart forgets every grant); every line from
 * that grant then says so. False from an app too old to forget one.
 */
export async function forgetAutoGrant(answer: AutoAnswer): Promise<boolean> {
  const grantId = answer.auto.grantId;
  const forget = threadsBridge()?.forgetApprovalGrant;
  if (!grantId || !forget) return false;
  await forget({ threadId: answer.threadId, grantId });
  const list = autos.get(answer.threadId) ?? NO_AUTOS;
  setAutos(
    answer.threadId,
    list.map((each) =>
      each.auto.grantId === grantId ? { ...each, forgotten: true } : each,
    ),
  );
  return true;
}

/** The chats with a card waiting on you: the list marks them "Needs you". */
export function useWaitingThreads(): ReadonlySet<string> {
  const seen = useSyncExternalStore(watch, snapshot, () => 0);
  return useMemo(() => {
    void seen;
    return new Set(pending.keys());
  }, [seen]);
}

/**
 * Answer a card. It leaves at once. False when the app no longer had it
 * waiting (timed out, run over); throws, with the card back, when the answer
 * could not reach the app at all.
 */
export async function answerApproval(
  card: PendingApproval,
  decision: ApprovalDecision,
  reason?: string,
): Promise<boolean> {
  const bridge = threadsBridge();
  if (!bridge?.answerApproval) return false;
  without(card.threadId, card.ask.approvalId);
  const trimmed = reason?.trim();
  try {
    const reply = await bridge.answerApproval({
      runId: card.runId,
      approvalId: card.ask.approvalId,
      decision,
      ...(trimmed ? { reason: trimmed } : {}),
    });
    // A no with a reason: the reason may be worth keeping as a rule.
    if (decision === "deny" && trimmed) {
      const kept = (denials.get(card.threadId) ?? NO_DENIALS).filter(
        (denial) => denial.ask.approvalId !== card.ask.approvalId,
      );
      setDenials(card.threadId, [
        ...kept.slice(-(MAX_DENIALS - 1)),
        {
          runId: card.runId,
          threadId: card.threadId,
          ask: card.ask,
          reason: trimmed,
        },
      ]);
    }
    return reply.ok;
  } catch (err) {
    // The answer never reached the app: the card comes back to be answered again.
    const cards = pending.get(card.threadId) ?? EMPTY;
    if (!cards.some((each) => each.ask.approvalId === card.ask.approvalId)) {
      set(card.threadId, [card, ...cards]);
    }
    throw err;
  }
}

/** Forget every card: for tests. */
export function resetApprovals(): void {
  pending = new Map();
  denials = new Map();
  autos = new Map();
  autoCounts = new Map();
  unlisten?.();
  unlisten = null;
  changed();
}
