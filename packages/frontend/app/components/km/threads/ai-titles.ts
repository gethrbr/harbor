/**
 * AI chat titles: the person's own agent names each chat the list shows, once, in 2 to 6
 * words, on its cheapest model and their own login (the desktop app's `chat-titles.ts`).
 *
 * The local rule's title (`hooks/_title.mjs`) shows until the AI title lands, then the row
 * crossfades to it. Asked only for chats whose first answer has finished (a reply is kept and
 * no run is going), with asks to write from, and no name the person gave: their rename always
 * wins. Off in Settings > Chats ("Write chat titles with AI"): nothing is asked and the local
 * rule's titles show.
 */
import { useEffect, useMemo, useState } from "react";

import { type AgentThread, threadsBridge } from "./model";

/** A chat the app may title: its id, agent and first asks. */
export interface TitleCandidate {
  readonly id: string;
  readonly vendor: string;
  readonly asks: string[];
}

/**
 * How many of the newest chats are titled without being seen. A new install (or a new
 * userData) has no titles kept, so the first run is capped: older chats are titled only once
 * their row scrolls into view or they are opened.
 */
export const NEWEST_TITLED = 30;

/** The chats that may be titled now: the {@link NEWEST_TITLED} newest, the ones seen, the open one. */
export function titleScope(
  threads: readonly AgentThread[],
  seen: ReadonlySet<string>,
  openId: string | null,
): Set<string> {
  const newest = [...threads]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, NEWEST_TITLED)
    .map((thread) => thread.id);
  return new Set([...newest, ...seen, ...(openId === null ? [] : [openId])]);
}

/**
 * The shown chats worth an AI title: in `scope` ({@link titleScope}), their first answer has
 * finished (a reply is kept and none runs now), they have asks to write from, and the person
 * gave them no name.
 */
export function titleCandidates(
  threads: readonly AgentThread[],
  running: ReadonlySet<string>,
  names: Readonly<Record<string, string>>,
  scope: ReadonlySet<string>,
): TitleCandidate[] {
  return threads
    .filter(
      (thread) =>
        scope.has(thread.id) &&
        thread.reply !== null &&
        !running.has(thread.id) &&
        names[thread.id] === undefined &&
        (thread.asks?.length ?? 0) > 0,
    )
    .map((thread) => ({
      id: thread.id,
      vendor: thread.vendor,
      asks: [...(thread.asks ?? [])],
    }));
}

/** True when both lists name the same chats in the same order. */
export function sameChats(
  a: readonly TitleCandidate[],
  b: readonly TitleCandidate[],
): boolean {
  return a.length === b.length && a.every((chat, i) => chat.id === b[i]?.id);
}

/** The threads with each AI title in place of the local rule's; the rest as they are. */
export function withAiTitles(
  threads: readonly AgentThread[],
  titles: Readonly<Record<string, string>>,
): AgentThread[] {
  return threads.map((thread) => {
    const title = titles[thread.id];
    return title === undefined || title === thread.title
      ? thread
      : { ...thread, title };
  });
}

const NONE: Readonly<Record<string, string>> = Object.freeze({});

/**
 * The AI titles of `candidates`, by thread id: the kept ones at once, the rest as they land.
 * Asks the app each time `candidates` is a new list, so the caller keeps one list per set of
 * chats (`sameChats`). Empty when `on` is false or the app is from before AI titles.
 */
export function useAiTitles(
  candidates: readonly TitleCandidate[],
  on: boolean,
): Readonly<Record<string, string>> {
  const [titles, setTitles] = useState<Record<string, string>>({});
  const bridge = threadsBridge();
  const canAsk = on && typeof bridge?.chatTitles === "function";

  useEffect(() => {
    if (!on || !bridge?.onChatTitle) return;
    return bridge.onChatTitle(({ id, title }) =>
      setTitles((all) => (all[id] === title ? all : { ...all, [id]: title })),
    );
  }, [on, bridge]);

  useEffect(() => {
    if (!canAsk || candidates.length === 0 || !bridge?.chatTitles) return;
    let live = true;
    bridge
      .chatTitles({ chats: candidates.map((chat) => ({ ...chat })) })
      .then((reply) => {
        if (!live || Object.keys(reply.titles).length === 0) return;
        setTitles((all) => ({ ...all, ...reply.titles }));
      })
      .catch(() => {
        // An app that cannot title chats: the local rule's titles stay.
      });
    return () => {
      live = false;
    };
  }, [canAsk, candidates, bridge]);

  return useMemo(() => (on ? titles : NONE), [on, titles]);
}

/**
 * The thread ids whose row in the list has been on screen, collected while the page is open:
 * an older chat is titled once it scrolls into view. Watches the `[data-thread-list]` rows,
 * new ones included. Nothing in a browser without IntersectionObserver.
 */
export function useSeenRows(): ReadonlySet<string> {
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (
      typeof IntersectionObserver === "undefined" ||
      typeof MutationObserver === "undefined"
    ) {
      return;
    }
    const watched = new WeakSet<Element>();
    const onScreen = new IntersectionObserver((entries) => {
      const ids = entries
        .filter((entry) => entry.isIntersecting)
        .map((entry) => entry.target.getAttribute("data-thread-id"))
        .filter((id): id is string => id !== null);
      if (ids.length === 0) return;
      setSeen((before) =>
        ids.every((id) => before.has(id))
          ? before
          : new Set([...before, ...ids]),
      );
    });
    const watchRows = (): void => {
      for (const row of document.querySelectorAll(
        "[data-thread-list] [data-thread-id]",
      )) {
        if (watched.has(row)) continue;
        watched.add(row);
        onScreen.observe(row);
      }
    };
    watchRows();
    const added = new MutationObserver(watchRows);
    added.observe(document.body, { childList: true, subtree: true });
    return () => {
      added.disconnect();
      onScreen.disconnect();
    };
  }, []);
  return seen;
}
