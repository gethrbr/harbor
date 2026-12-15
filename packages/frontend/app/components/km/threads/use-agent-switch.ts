/**
 * The open chat's switch between agents, for the Threads page: the chat read
 * from every session it moved through, where the next message goes, what a
 * switch picked in the box would carry, and keeping the link once the new
 * agent's chat exists. The pure parts are in `switches.ts`.
 */
import { useCallback, useMemo, useRef, useState } from "react";

import { useQueries } from "@tanstack/react-query";

import { useKnowledgeItems, useSummary } from "@/components/km/api";

import type { DraftImage } from "./attachments";
import {
  type AgentThread,
  type RunEffort,
  type RunMode,
  snapshotLines,
  type ThreadDetail,
  type ThreadMessage,
} from "./model";
import {
  activeSegment,
  awayPreface,
  type Carried,
  folderRules,
  groupOf,
  learnedRules,
  mergeDetails,
  messagesSince,
  rememberSwitch,
  sessionsOf,
  type SwitchGroup,
  switchPreface,
} from "./switches";
import { carryMarks } from "./thread-marks";
import { type RunTarget, type SendOptions, targetOf } from "./use-thread-run";

/** A switch picked in the box, waiting for the next message. */
interface PendingSwitch {
  /** The chat it was picked in. */
  openId: string;
  vendor: string;
  model: string | null;
  /** The id the new agent's chat starts under, when it is new to this chat. */
  newId: string;
}

/** A switch sent, until its run says which session it became. */
interface SentSwitch {
  from: { sessionId: string; vendor: string };
  /** The id the switch's message was sent to: only that answer's end is the switch's. */
  to: string;
  vendor: string;
  model: string | null;
  back: boolean;
  at: string;
}

/** What a finished switch became: the chat to open, and the model it runs on. */
export interface SwitchDone {
  sessionId: string;
  model: string | null;
  /** The agent was new to the chat: its chat needs the chat's name. */
  isNew: boolean;
}

type Send = (
  text: string,
  images?: readonly DraftImage[],
  options?: SendOptions,
) => Promise<boolean>;

export interface AgentSwitch {
  /** The chat's group, or null for a chat on one agent. */
  group: SwitchGroup | null;
  /** The whole chat across its sessions, or the open one's as read. */
  detail: ThreadDetail | null;
  /** Where the next message goes. */
  target: RunTarget | null;
  /** The agent picked for the next message, when it is not the one in the chat now. */
  pending: { vendor: string; model: string | null; back: boolean } | null;
  /** What the pending switch carries, counted for the line under the box. */
  carried: Carried | null;
  /** The agent the chat is on now, or null with no chat open. */
  vendor: string | null;
  /**
   * Pick an agent (and model) in the box: true when it is a switch. Picking
   * the chat's own agent drops a pending switch and says false.
   */
  pick: (vendor: string, model: string | null) => boolean;
  /** Drop the pending switch. */
  cancel: () => void;
  /** The box's send, carrying the chat when a switch is pending. */
  wrapSend: (
    send: Send,
  ) => (text: string, images?: DraftImage[]) => Promise<boolean>;
  /** Call when a run ends: the switch it was, once its session is known. */
  onDone: (sessionId: string | null, sentFrom: string) => SwitchDone | null;
  /**
   * Switch to `vendor` and send `text` there at once, carrying the chat (the
   * limit relay). `pick` then a send in the same tick would not carry it:
   * the pending switch is only read on the next render. True when sent.
   */
  relayTo: (relay: Relay) => Promise<boolean>;
}

/** A switch made in code, sent at once (`relayTo`). */
export interface Relay {
  /** The page's send. */
  send: Send;
  vendor: string;
  model: string | null;
  /** How hard the new agent thinks; null keeps its own default. */
  effort: RunEffort | null;
  /** The mode it runs in, fitted to the new agent. */
  mode?: RunMode;
  text: string;
}

/** The project a folder is in, by its name, then the thread's repo name. */
export function repoIdOf(
  thread: AgentThread | null,
  repos: readonly { id: string; name: string }[],
): string | null {
  if (!thread) return null;
  const folder = thread.cwd?.split("/").filter(Boolean).pop() ?? null;
  for (const name of [folder, thread.repo]) {
    const found = name ? repos.find((repo) => repo.name === name) : undefined;
    if (found) return found.id;
  }
  return null;
}

export function useAgentSwitch(input: {
  groups: readonly SwitchGroup[];
  threads: readonly AgentThread[];
  open: AgentThread | null;
  /** The open session's chat as read, or null until it is. */
  openDetail: ThreadDetail | null;
  /** Reads one session's chat. */
  read: (id: string) => Promise<ThreadDetail>;
  /** The query key the page reads chats under. */
  queryKey: readonly unknown[];
  enabled: boolean;
}): AgentSwitch {
  const { groups, threads, open, openDetail, read, queryKey, enabled } = input;
  const group = open ? groupOf(groups, open.id) : null;

  // Every other session of the group, read the same way as the open one.
  const others = useMemo(
    () =>
      group
        ? sessionsOf(group).filter((segment) => segment.sessionId !== open?.id)
        : [],
    [group, open?.id],
  );
  const reads = useQueries({
    queries: others.map((segment) => ({
      queryKey: [
        ...queryKey,
        "chat",
        segment.sessionId,
        threads.find((thread) => thread.id === segment.sessionId)?.at ?? null,
      ],
      queryFn: () => read(segment.sessionId),
      enabled,
    })),
  });
  const otherDetails = reads.map((result) => result.data ?? null);
  const otherKey = otherDetails
    .map((detail) => detail?.messages.length ?? -1)
    .join(",");

  const active = group ? activeSegment(group) : null;
  const detail = useMemo((): ThreadDetail | null => {
    if (!group || !open || !openDetail) return openDetail;
    const parts = [
      { detail: openDetail, vendor: open.vendor },
      ...others.flatMap((segment, index) => {
        const found = otherDetails[index];
        return found ? [{ detail: found, vendor: segment.vendor }] : [];
      }),
    ];
    return mergeDetails(parts, {
      id: active?.sessionId ?? open.id,
      vendor: active?.vendor ?? open.vendor,
    });
    // `otherKey` stands for the other reads, a new array each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [group, open, openDetail, others, otherKey, active]);

  const base = useMemo(
    (): RunTarget | null =>
      open && active
        ? {
            id: active.sessionId,
            vendor: active.vendor,
            cwd: open.cwd,
            newChat: false,
          }
        : targetOf(open),
    [open, active],
  );

  const [picked, setPicked] = useState<PendingSwitch | null>(null);
  const pendingNow =
    picked &&
    open &&
    picked.openId === open.id &&
    base &&
    picked.vendor !== base.vendor
      ? picked
      : null;
  const backTo =
    pendingNow && group
      ? (sessionsOf(group).find(
          (segment) => segment.vendor === pendingNow.vendor,
        ) ?? null)
      : null;

  const target: RunTarget | null =
    pendingNow && base
      ? backTo
        ? {
            id: backTo.sessionId,
            vendor: pendingNow.vendor,
            cwd: base.cwd,
            newChat: false,
          }
        : {
            id: pendingNow.newId,
            vendor: pendingNow.vendor,
            cwd: base.cwd,
            newChat: true,
          }
      : base;
  const targetId = target?.id ?? null;

  // What Harbor knows to carry: the chat, what it learned here, the folder's rules.
  const summary = useSummary();
  const items = useKnowledgeItems();
  const messages = useMemo((): readonly ThreadMessage[] => {
    if (detail) return detail.messages;
    if (!open) return [];
    return snapshotLines(open).flatMap((line) =>
      line.kind === "message" ? [line.message] : [],
    );
  }, [detail, open]);
  const repoId = repoIdOf(open, summary.data?.repos ?? []);
  const folder = useMemo(
    () => folderRules(items.data ?? [], repoId),
    [items.data, repoId],
  );

  // What a switch to `vendor` carries: what happened since it left when it
  // was in this chat before, else the whole chat.
  const carryTo = useCallback(
    (vendor: string, back: boolean, textLength: number): Carried | null => {
      if (!base) return null;
      if (back && group) {
        const since = messagesSince(group, vendor, messages);
        return awayPreface({
          messages: since.messages,
          from: base.vendor,
          learned: learnedRules(detail?.learned, since.leftAt),
          textLength,
        });
      }
      return switchPreface({
        messages,
        from: base.vendor,
        learned: learnedRules(detail?.learned),
        folder,
        textLength,
      });
    },
    [base, group, messages, detail?.learned, folder],
  );
  const carry = useCallback(
    (textLength: number): Carried | null =>
      pendingNow
        ? carryTo(pendingNow.vendor, backTo !== null, textLength)
        : null,
    [carryTo, pendingNow, backTo],
  );
  const carried = useMemo(() => carry(0), [carry]);

  const sent = useRef<SentSwitch | null>(null);
  const baseVendor = base?.vendor ?? null;
  const pick = useCallback(
    (vendor: string, model: string | null): boolean => {
      if (!open || vendor === baseVendor) {
        setPicked(null);
        return false;
      }
      setPicked({ openId: open.id, vendor, model, newId: crypto.randomUUID() });
      return true;
    },
    [open, baseVendor],
  );
  const cancel = useCallback(() => setPicked(null), []);

  const wrapSend = useCallback(
    (send: Send) =>
      async (text: string, images?: DraftImage[]): Promise<boolean> => {
        const words = carry(text.length);
        if (!pendingNow || !base || !words || !targetId) {
          return send(text, images);
        }
        sent.current = {
          from: { sessionId: base.id, vendor: base.vendor },
          to: targetId,
          vendor: pendingNow.vendor,
          model: pendingNow.model,
          back: backTo !== null,
          at: new Date().toISOString(),
        };
        const taken = await send(text, images, { preface: words.preface });
        if (!taken) sent.current = null;
        return taken;
      },
    [carry, pendingNow, base, backTo, targetId],
  );

  const relayTo = useCallback(
    async (relay: Relay): Promise<boolean> => {
      if (!open || !base || relay.vendor === base.vendor) return false;
      const back = group
        ? (sessionsOf(group).find(
            (segment) => segment.vendor === relay.vendor,
          ) ?? null)
        : null;
      const words = carryTo(relay.vendor, back !== null, relay.text.length);
      if (!words) return false;
      const newId = crypto.randomUUID();
      const to: RunTarget = back
        ? {
            id: back.sessionId,
            vendor: relay.vendor,
            cwd: base.cwd,
            newChat: false,
          }
        : { id: newId, vendor: relay.vendor, cwd: base.cwd, newChat: true };
      sent.current = {
        from: { sessionId: base.id, vendor: base.vendor },
        to: to.id,
        vendor: relay.vendor,
        model: relay.model,
        back: back !== null,
        at: new Date().toISOString(),
      };
      // The box shows the new agent at once, as after a pick.
      setPicked({
        openId: open.id,
        vendor: relay.vendor,
        model: relay.model,
        newId,
      });
      const taken = await relay.send(relay.text, [], {
        preface: words.preface,
        ...(relay.mode ? { mode: relay.mode } : {}),
        to: { target: to, model: relay.model, effort: relay.effort },
      });
      if (!taken) {
        sent.current = null;
        setPicked(null);
      }
      return taken;
    },
    [open, base, group, carryTo],
  );

  const onDone = useCallback(
    (sessionId: string | null, sentFrom: string): SwitchDone | null => {
      const done = sent.current;
      // Another chat's answer ended meanwhile: the switch still waits for its own.
      if (!done || done.to !== sentFrom) return null;
      sent.current = null;
      if (!sessionId) return null;
      rememberSwitch(done.from, { sessionId, vendor: done.vendor }, done.at);
      carryMarks(done.from.sessionId, sessionId);
      setPicked(null);
      return { sessionId, model: done.model, isNew: !done.back };
    },
    [],
  );

  return {
    group,
    detail,
    target,
    pending: pendingNow
      ? {
          vendor: pendingNow.vendor,
          model: pendingNow.model,
          back: backTo !== null,
        }
      : null,
    carried,
    vendor: baseVendor,
    pick,
    cancel,
    wrapSend,
    onDone,
    relayTo,
  };
}
