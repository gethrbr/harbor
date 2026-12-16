/**
 * Combine, as it runs on the Threads page (`combine.ts` holds the words):
 *
 * 1. "Combine into <agent>" under the list opens New chat at once, on that
 *    agent in the newest chat's folder, saying "Combining 3 chats into
 *    Claude Code..." in place of the empty form.
 * 2. Meanwhile every picked chat is read, in parallel, a chat that moved
 *    between agents as one.
 * 3. Once New chat is open on that agent and folder, its first message goes:
 *    the chats Harbor carried, then "Combine these 3 chats into this one."
 * 4. When that first answer ends, the page keeps which chats the new one took
 *    in (`rememberCombine`) and names it after them.
 *
 * A chat that cannot be read still goes, named, with where its work is; only
 * when none can be read does nothing start, and the person is told why.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import {
  combinePreface,
  combineProblem,
  type CombineChat,
  type CombineSource,
  newestFirst,
} from "./combine";
import type { AgentThread, ThreadDetail } from "./model";

/** A combine whose chats are read, waiting for New chat to be ready to send it. */
interface PendingCombine {
  readonly vendor: string;
  readonly folder: string;
  readonly text: string;
  readonly preface: string;
  readonly sources: readonly CombineSource[];
}

export interface CombineFlowInput {
  /** New chat is open with this agent and folder, or null on a chat. */
  readonly newChat: { vendor: string; folder: string | null } | null;
  /** An answer is running in New chat. */
  readonly running: boolean;
  /** Each picked chat's title as the list shows it. */
  readonly titleOf: (thread: AgentThread) => string;
  /** Reads one chat whole (every session of a chat that moved agents). */
  readonly read: (id: string) => Promise<ThreadDetail>;
  /** Open New chat on this agent, in this folder, in the folder itself (no new worktree). */
  readonly openNewChat: (vendor: string, folder: string) => void;
  /** Send New chat's first message with what Harbor carried; false when nothing went. */
  readonly send: (
    text: string,
    preface: string,
    sources: readonly CombineSource[],
  ) => Promise<boolean>;
  /** Say why a combine did not happen. */
  readonly fail: (title: string, why: string) => void;
}

export interface CombineFlow {
  /** Combine these chats into a new chat on `vendor`. */
  readonly combine: (chats: readonly AgentThread[], vendor: string) => void;
  /** A combine on its way into New chat, until its first message has gone. */
  readonly combining: { count: number; vendor: string } | null;
}

function errorWords(failure: unknown): string {
  return failure instanceof Error ? failure.message : "it could not be read";
}

export function useCombineFlow(input: CombineFlowInput): CombineFlow {
  const latest = useRef(input);
  latest.current = input;
  const [combining, setCombining] = useState<{
    count: number;
    vendor: string;
  } | null>(null);
  const [pending, setPending] = useState<PendingCombine | null>(null);
  // The combine under way: a second click while one runs is not another.
  const busy = useRef(false);
  // Which combine is current: one let go while its chats were read never sends.
  const runNumber = useRef(0);

  const combine = useCallback(
    (picked: readonly AgentThread[], vendor: string): void => {
      if (busy.current) return;
      const { titleOf, read, openNewChat, fail } = latest.current;
      const problem = combineProblem(picked);
      if (problem) {
        fail("These chats were not combined", problem);
        return;
      }
      const chats = newestFirst(picked);
      const folder = chats[0]?.cwd;
      if (!folder) return;
      busy.current = true;
      runNumber.current += 1;
      const mine = runNumber.current;
      setCombining({ count: chats.length, vendor });
      openNewChat(vendor, folder);
      void (async () => {
        const read_ = await Promise.all(
          chats.map(async (thread): Promise<CombineChat> => {
            const base = {
              id: thread.id,
              title: titleOf(thread),
              vendor: thread.vendor,
              cwd: thread.cwd,
              branch: thread.branch,
            };
            try {
              return { ...base, detail: await read(thread.id) };
            } catch (failure) {
              return { ...base, detail: null, error: errorWords(failure) };
            }
          }),
        );
        if (runNumber.current !== mine) return;
        // Oldest first in the message: the order the work happened in.
        const ordered = [...read_].reverse();
        if (ordered.every((chat) => chat.detail === null)) {
          busy.current = false;
          setCombining(null);
          latest.current.fail(
            "These chats were not combined",
            `Harbor could not read any of them: ${ordered[0]?.error ?? "no chat answered"}. Try again in a moment.`,
          );
          return;
        }
        const carried = combinePreface(ordered);
        setPending({
          vendor,
          folder,
          text: carried.text,
          preface: carried.preface,
          sources: ordered.map((chat) => ({
            id: chat.id,
            title: chat.title,
            vendor: chat.vendor,
            branch: chat.branch,
          })),
        });
      })();
    },
    [],
  );

  // New chat opened for the combine under way. Left before its first message
  // went (another chat opened), the combine is let go: it never starts later,
  // in a New chat opened for something else.
  const sawNewChat = useRef(false);
  useEffect(() => {
    if (!combining) {
      sawNewChat.current = false;
      return;
    }
    if (input.newChat) {
      sawNewChat.current = true;
      return;
    }
    if (!sawNewChat.current) return;
    sawNewChat.current = false;
    runNumber.current += 1;
    busy.current = false;
    setPending(null);
    setCombining(null);
  }, [combining, input.newChat]);

  // The chats are read: once New chat is open on that agent and folder, and
  // nothing answers there, the first message goes.
  useEffect(() => {
    if (!pending || !busy.current) return;
    const { newChat, running } = input;
    if (running || !newChat) return;
    if (newChat.vendor !== pending.vendor || newChat.folder !== pending.folder)
      return;
    setPending(null);
    void latest.current
      .send(pending.text, pending.preface, pending.sources)
      .then((went) => {
        if (!went) {
          latest.current.fail(
            "These chats were not combined",
            "The new chat did not start. Check that the agent is signed in, then press Combine again.",
          );
        }
      })
      .finally(() => {
        busy.current = false;
        setCombining(null);
      });
  }, [pending, input]);

  return { combine, combining };
}
