/**
 * Reading a chat before it is opened, so switching lands on a chat already
 * read and draws at once. A read is the CLI spawned once (0.2 s to start, up
 * to about 1.5 s for a long transcript), so it is done on intent: a row held
 * under the pointer for 80 ms, a row given keyboard focus, and the chats
 * above and below the open one (where J, K and the arrows go next).
 *
 * At most two reads run at once; more wait, newest first, and only a few
 * wait. Nothing is read ahead while an agent is answering, so the answer's
 * own reads never queue behind guesses.
 */
import { useCallback, useEffect, useRef } from "react";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";

import type { AgentThread, ThreadDetail } from "./model";

/** How long a read chat counts as fresh: its key already carries the chat's last change. */
export const CHAT_STALE_MS = 5 * 60_000;
/** How long a chat read and no longer shown stays in memory. */
export const CHAT_GC_MS = 30 * 60_000;
/** How long the pointer rests on a row before it is read ahead. */
export const HOVER_INTENT_MS = 80;
/** Reads ahead at once, and how many may wait. */
const MAX_READS = 2;
const MAX_WAITING = 4;

/** The query key a chat is read under; the page's own query uses the same. */
export function chatKey(
  base: readonly unknown[],
  thread: Pick<AgentThread, "id" | "at">,
): readonly unknown[] {
  return [...base, "chat", thread.id, thread.at];
}

/** True when this chat is read, or being read, under its current key. */
function known(client: QueryClient, key: readonly unknown[]): boolean {
  const state = client.getQueryState(key);
  return (
    state !== undefined &&
    (state.data !== undefined || state.fetchStatus === "fetching")
  );
}

export interface ChatPrefetch {
  /** A row the person is about to open: read it ahead. */
  intent: (id: string) => void;
}

export function useChatPrefetch({
  threads,
  order,
  openId,
  openReady,
  base,
  read,
  enabled,
  paused,
}: {
  /** Every thread, to find a row's by its id. */
  threads: readonly AgentThread[];
  /** The rows as the list shows them, for the open chat's neighbours. */
  order: readonly AgentThread[];
  openId: string | null;
  /** The open chat is read: only then do its neighbours start. */
  openReady: boolean;
  /** The page's threads key, the start of every chat's key. */
  base: readonly unknown[];
  read: (id: string) => Promise<ThreadDetail>;
  /** False where this app cannot read a whole chat. */
  enabled: boolean;
  /** True while an agent is answering: nothing is read ahead. */
  paused: boolean;
}): ChatPrefetch {
  const client = useQueryClient();
  const reading = useRef(0);
  const waiting = useRef<AgentThread[]>([]);
  const live = useRef({ threads, base, read, enabled, paused });
  live.current = { threads, base, read, enabled, paused };

  const start = useCallback(
    (thread: AgentThread): void => {
      const { base: root, read: readChat } = live.current;
      const key = chatKey(root, thread);
      if (known(client, key)) return;
      reading.current += 1;
      void client
        .prefetchQuery({
          queryKey: key,
          queryFn: () => readChat(thread.id),
          staleTime: CHAT_STALE_MS,
          gcTime: CHAT_GC_MS,
        })
        .finally(() => {
          reading.current -= 1;
          const next = waiting.current.shift();
          if (next && !live.current.paused) start(next);
        });
    },
    [client],
  );

  const ahead = useCallback(
    (thread: AgentThread): void => {
      const { base: root, enabled: can, paused: busy } = live.current;
      if (!can || busy || known(client, chatKey(root, thread))) return;
      if (reading.current < MAX_READS) {
        start(thread);
        return;
      }
      // Newest first: the row just pointed at matters more than an older guess.
      waiting.current = [
        thread,
        ...waiting.current.filter((each) => each.id !== thread.id),
      ].slice(0, MAX_WAITING);
    },
    [client, start],
  );

  const intent = useCallback(
    (id: string): void => {
      const thread = live.current.threads.find((each) => each.id === id);
      if (thread) ahead(thread);
    },
    [ahead],
  );

  // The chats above and below the open one, once it is in.
  const at = openId === null ? -1 : order.findIndex((t) => t.id === openId);
  const above = at > 0 ? order[at - 1] : undefined;
  const below = at >= 0 ? order[at + 1] : undefined;
  useEffect(() => {
    if (!openReady || paused) return;
    if (below) ahead(below);
    if (above) ahead(above);
  }, [openReady, paused, above, below, ahead]);

  // Waiting guesses are dropped while an agent answers.
  useEffect(() => {
    if (paused) waiting.current = [];
  }, [paused]);

  return { intent };
}

/**
 * A chat read before Harbor said what it learned (`learnedLate`) is read once
 * more, waiting for the answer, and the learnings fill in where it is cached.
 * The chat never waits on them; a chat never stays without them either.
 */
export function useLateLearnings({
  queryKey,
  detail,
  readLearned,
}: {
  queryKey: readonly unknown[];
  detail: ThreadDetail | undefined;
  readLearned: (id: string) => Promise<ThreadDetail>;
}): void {
  const client = useQueryClient();
  const asked = useRef(new Set<string>());
  const late = detail?.learnedLate === true ? detail.id : null;
  const keyText = JSON.stringify(queryKey);
  useEffect(() => {
    if (late === null || asked.current.has(keyText)) return;
    asked.current.add(keyText);
    const key = JSON.parse(keyText) as unknown[];
    readLearned(late)
      .then((fresh) =>
        client.setQueryData<ThreadDetail>(key, (old) =>
          old
            ? { ...old, learned: fresh.learned, learnedLate: undefined }
            : old,
        ),
      )
      // Still no answer: the chat keeps `learned: null`, as when Harbor cannot be asked.
      .catch(() => asked.current.delete(keyText));
  }, [client, keyText, late, readLearned]);
}
