/**
 * Handing a chat's work to another agent, the Harbor way (`handoffs.ts`):
 *
 * 1. "Hand off" sends the hooks' own "handoff" to the chat's agent, which
 *    writes its note in that answer; the Stop hook saves it with this chat's
 *    session (`_handoff.mjs`, `handoffAtStop`).
 * 2. When that answer ends, the saved handoff is read back from the server
 *    (`savedSince`). None means the reply had no complete note, and the
 *    person is told so.
 * 3. New chat opens on the picked agent in the same folder, and its first
 *    message is "handoff pick <id>", which the prompt hook loads
 *    (`handoffForPrompt`). Pick up on New chat starts at this step.
 * 4. When the new chat's first answer ends, the link from the handoff to it is
 *    kept on this computer (`rememberHandoffLink`).
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";

import {
  HANDOFFS_KEY,
  type HandoffRow,
  readHandoffs,
} from "@/lib/api/handoffs";

import {
  HANDOFF_WORDS,
  pickWords,
  rememberHandoffLink,
  savedSince,
} from "./handoffs";

/** How often, and how far apart, the saved note is looked for after the answer ends. */
export const SAVED_TRIES = 4;
export const SAVED_GAP_MS = 750;

/** A handoff from the open chat, waiting for its note. */
export interface HandingOff {
  readonly fromId: string;
  readonly vendor: string;
  readonly folder: string;
  readonly since: string;
}

/** A pickup waiting for the New chat page to be ready to send it. */
interface PendingPick {
  readonly handoffId: string;
  readonly vendor: string;
  readonly folder: string;
}

export interface HandoffFlowInput {
  /** The chat the box writes to now, or null on New chat. */
  readonly chat: { id: string; cwd: string | null } | null;
  /** New chat is open, with this agent and folder, under this draft id. */
  readonly newChat: {
    id: string;
    vendor: string;
    folder: string | null;
  } | null;
  /** An answer is running in the open chat or the new one. */
  readonly running: boolean;
  /** Send to the open chat, or start the new one; resolves false when nothing went. */
  readonly send: (text: string) => Promise<boolean>;
  /** Open New chat on this agent and folder. */
  readonly openNewChat: (vendor: string, folder: string) => void;
  /** Say why a handoff did not happen. */
  readonly fail: (title: string, why: string) => void;
  /** Read every box once; the server in the app, a stub in tests. */
  readonly read?: () => Promise<HandoffRow[]>;
  readonly wait?: (ms: number) => Promise<void>;
}

export interface HandoffFlow {
  /** The open chat's handoff under way, or null. */
  readonly handingOff: HandingOff | null;
  /** "Hand off" to `vendor`. */
  readonly handOff: (vendor: string) => void;
  /** Pick up on New chat: start it with this handoff. */
  readonly pickUp: (row: HandoffRow) => void;
  /** An answer ended; the page's own handling goes on after. */
  /** An answer ended: the chat it lives on, and the id it was sent to (`RunDone`). */
  readonly onRunDone: (sessionId: string | null, sentFrom: string) => void;
  /**
   * A handoff is on its way into New chat: from the note being saved until its
   * first message has gone. The page shows that, not the empty New chat form.
   */
  readonly picking: { vendor: string } | null;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

async function readBoth(): Promise<HandoffRow[]> {
  const [mine, toMe] = await Promise.all([
    readHandoffs("mine"),
    readHandoffs("to-me"),
  ]);
  return [...mine, ...toMe];
}

export function useHandoffFlow(input: HandoffFlowInput): HandoffFlow {
  const client = useQueryClient();
  const latest = useRef(input);
  latest.current = input;
  const [handingOff, setHandingOff] = useState<HandingOff | null>(null);
  const handingRef = useRef<HandingOff | null>(null);
  const [pending, setPending] = useState<PendingPick | null>(null);
  const [picking, setPicking] = useState<{ vendor: string } | null>(null);
  // The pickup the new chat's first message went out with, for its link: the
  // draft id it went to and its agent, so only that answer's end links it.
  const sentPick = useRef<{ id: string; to: string; vendor: string } | null>(
    null,
  );

  const setHanding = (next: HandingOff | null): void => {
    handingRef.current = next;
    setHandingOff(next);
  };

  const handOff = useCallback((vendor: string): void => {
    const { chat, running, send } = latest.current;
    if (!chat?.cwd || running || handingRef.current) return;
    const next: HandingOff = {
      fromId: chat.id,
      vendor,
      folder: chat.cwd,
      since: new Date().toISOString(),
    };
    setHanding(next);
    void send(HANDOFF_WORDS).then((went) => {
      if (!went && handingRef.current === next) setHanding(null);
    });
  }, []);

  const sendPick = useCallback((id: string): void => {
    const { running, send, newChat } = latest.current;
    if (running) return;
    // Only a new chat's first message is linked to the handoff it picks up.
    const sent = newChat
      ? { id, to: newChat.id, vendor: newChat.vendor }
      : null;
    sentPick.current = sent;
    void send(pickWords(id)).then((went) => {
      setPicking(null);
      if (!went && sent && sentPick.current === sent) sentPick.current = null;
    });
  }, []);
  const pickUp = useCallback(
    (row: HandoffRow): void => sendPick(row.id),
    [sendPick],
  );

  // The note is saved: once New chat is open on the picked agent and folder,
  // its first message picks the handoff up.
  useEffect(() => {
    if (!pending) return;
    const { newChat, running } = input;
    if (running || !newChat) return;
    if (newChat.vendor !== pending.vendor || newChat.folder !== pending.folder)
      return;
    setPending(null);
    sendPick(pending.handoffId);
  }, [pending, input, sendPick]);

  const onRunDone = useCallback(
    (sessionId: string | null, sentFrom: string): void => {
      const picked = sentPick.current;
      if (picked && picked.to === sentFrom) {
        sentPick.current = null;
        if (!sessionId) return;
        rememberHandoffLink({
          handoffId: picked.id,
          toId: sessionId,
          toVendor: picked.vendor,
          at: new Date().toISOString(),
        });
        void client.invalidateQueries({ queryKey: HANDOFFS_KEY });
        return;
      }
      const asked = handingRef.current;
      // Only the end of the answer Hand off asked for: another chat's end is not it.
      if (!asked || asked.fromId !== sentFrom) return;
      void (async () => {
        const read = latest.current.read ?? readBoth;
        const wait = latest.current.wait ?? sleep;
        let saved: HandoffRow | null = null;
        for (let attempt = 0; attempt < SAVED_TRIES && !saved; attempt += 1) {
          if (attempt > 0) await wait(SAVED_GAP_MS);
          try {
            saved = savedSince(await read(), asked.fromId, asked.since);
          } catch {
            saved = null;
          }
        }
        if (handingRef.current === asked) setHanding(null);
        void client.invalidateQueries({ queryKey: HANDOFFS_KEY });
        if (!saved) {
          latest.current.fail(
            "No handoff was saved",
            "The agent's reply had no complete handoff note (a Goal line and a Next section), so nothing was handed on. Try Hand off again.",
          );
          return;
        }
        setPicking({ vendor: asked.vendor });
        setPending({
          handoffId: saved.id,
          vendor: asked.vendor,
          folder: asked.folder,
        });
        latest.current.openNewChat(asked.vendor, asked.folder);
      })();
    },
    [client],
  );

  return { handingOff, handOff, pickUp, onRunDone, picking };
}
