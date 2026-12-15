/**
 * The limit relay on the Threads page: the meter by the box, the warning at
 * 90% once per chat, and what happens when a run ends because its agent ran
 * out. With "Move it by itself" the chat moves to the next agent in the
 * order at once; with "Ask me first" a card offers it as one click. The
 * pure parts are in `limit-relay.ts`, the cards in `relay-cards.tsx`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useNavigate } from "react-router";

import { useChatPrefs } from "./chat-prefs";
import { LimitMeter } from "./limit-meter";
import {
  fullestLimit,
  markWarned,
  relayChoice,
  relayWords,
  shouldWarn,
} from "./limit-relay";
import { useLivePlans } from "./live-plan";
import {
  currentLimits,
  isWritableAgent,
  type PlanLimit,
  type RunLimit,
  type ThreadUsage,
} from "./model";
import { useAgentCatalog } from "./model-picker";
import { LimitWarningCard, NoRelayCard, RelayOfferCard } from "./relay-cards";
import type { LiveRun } from "./use-thread-run";

/** Where "Change order" goes: the relay section of Settings, Chats. */
export const RELAY_SETTINGS = "/settings/chats#relay";

/** How long an agent that ran out with no reset known is passed over. */
const OUT_GUESS_MS = 60 * 60 * 1000;

/** Runs whose limit end was taken care of, by chat and send time, across opens. */
const handled = new Set<string>();
/** Agents that ran out on this page, as a window at 100% until they reset. */
const ranOut = new Map<string, PlanLimit>();

/** Forget what this page learned: for tests. */
export function resetLimitRelay(): void {
  handled.clear();
  ranOut.clear();
}

function noteRanOut(limit: RunLimit, now: number): void {
  ranOut.set(limit.vendor, {
    label: limit.label ?? "Usage limit",
    usedPercent: 100,
    windowMinutes: null,
    resetsAt: limit.resetsAt ?? new Date(now + OUT_GUESS_MS).toISOString(),
  });
}

export interface LimitRelayInput {
  /** The run's chat (the box's target), or null with none open. */
  chatId: string | null;
  /** The agent the box writes to. */
  vendor: string | null;
  /** The chat's own usage when it is the box agent's (Codex records its limits). */
  usage: Pick<ThreadUsage, "limits"> | null;
  /** The answer in this chat now, or the last one. */
  run: LiveRun | null;
  /** Stop the running answer ("Move it now" while it works). */
  stop: () => void;
  /** Switch the chat to `vendor` and send `text` there, carrying the chat. */
  relay: (vendor: string, text: string) => Promise<boolean>;
}

export interface LimitRelay {
  /** The meter for the box's property row, or null with no reading. */
  meter: React.ReactNode;
  /** A card for the chat's foot, or null. */
  card: React.ReactNode;
}

/** The open agent's windows: the chat's own reading first, else the newest run's. */
function limitsOf(
  vendor: string | null,
  usage: Pick<ThreadUsage, "limits"> | null,
  readings: ReadonlyMap<string, { limits: readonly PlanLimit[] }>,
): readonly PlanLimit[] {
  if (!vendor) return [];
  const own = usage?.limits ?? [];
  return currentLimits({
    limits: own.length > 0 ? own : (readings.get(vendor)?.limits ?? []),
  });
}

export function useLimitRelay(input: LimitRelayInput): LimitRelay {
  const { chatId, vendor, usage, run, stop, relay } = input;
  const navigate = useNavigate();
  const { prefs } = useChatPrefs();
  const catalog = useAgentCatalog();
  const installed = useMemo(
    () =>
      catalog
        .filter((entry) => entry.installed && isWritableAgent(entry.vendor))
        .map((entry) => entry.vendor),
    [catalog],
  );
  const asked = useMemo(
    () =>
      vendor && !installed.includes(vendor)
        ? [...installed, vendor]
        : installed,
    [installed, vendor],
  );
  const readings = useLivePlans(asked);
  const limits = useMemo(
    () => limitsOf(vendor, usage, readings),
    [vendor, usage, readings],
  );
  const fullest = fullestLimit(limits);

  const nextFor = useCallback(
    (limited: string): string | null => {
      const known = new Map<string, readonly PlanLimit[]>();
      for (const [each, plan] of readings) known.set(each, plan.limits);
      for (const [each, out] of ranOut) {
        known.set(each, [...(known.get(each) ?? []), out]);
      }
      return relayChoice({
        limited,
        order: prefs.relayOrder,
        installed,
        readings: known,
      });
    },
    [readings, prefs.relayOrder, installed],
  );
  const next = vendor ? nextFor(vendor) : null;

  const toSettings = useCallback(
    () => void navigate(RELAY_SETTINGS),
    [navigate],
  );

  // The warning: at 90% of the fullest window, once per chat and window.
  const [warning, setWarning] = useState<{
    chatId: string;
    limit: PlanLimit;
  } | null>(null);
  useEffect(() => {
    if (!chatId || !fullest || !shouldWarn(chatId, fullest)) return;
    markWarned(chatId, fullest);
    setWarning({ chatId, limit: fullest });
  }, [chatId, fullest]);

  // A run that ended on a limit: move the chat, or offer to.
  const [ended, setEnded] = useState<{
    chatId: string;
    limit: RunLimit;
  } | null>(null);
  const limit = run && !run.running ? (run.limit ?? null) : null;
  const sentAt = run?.sentAt ?? null;
  useEffect(() => {
    if (!chatId || !limit || !sentAt) return;
    const key = `${chatId}|${sentAt}`;
    if (handled.has(key)) return;
    handled.add(key);
    noteRanOut(limit, Date.now());
    const to = nextFor(limit.vendor);
    if (!to || prefs.relayMode !== "auto") {
      setEnded({ chatId, limit });
      return;
    }
    // A move that could not be sent leaves the card, so the way on is still there.
    void relay(to, relayWords(limit)).then((sent) => {
      if (!sent) setEnded({ chatId, limit });
    });
  }, [chatId, limit, sentAt, nextFor, prefs.relayMode, relay]);

  // "Move it now" while the agent works: stopped first, moved once it has.
  const moveAfterStop = useRef<RunLimit | null>(null);
  const running = run?.running ?? false;
  useEffect(() => {
    const from = moveAfterStop.current;
    if (running || !from || !next) return;
    moveAfterStop.current = null;
    void relay(next, relayWords(from, true));
  }, [running, next, relay]);

  const moveNow = (close: PlanLimit): void => {
    setWarning(null);
    if (!vendor || !next) return;
    const from: RunLimit = { vendor, label: close.label };
    if (running) {
      moveAfterStop.current = from;
      stop();
      return;
    }
    void relay(next, relayWords(from, true));
  };

  const meter =
    vendor && fullest ? (
      <LimitMeter
        vendor={vendor}
        limits={limits}
        installed={asked}
        onChangeOrder={toSettings}
      />
    ) : null;

  let card: React.ReactNode = null;
  if (ended && ended.chatId === chatId) {
    const to = nextFor(ended.limit.vendor);
    card = to ? (
      <RelayOfferCard
        limit={ended.limit}
        next={to}
        onContinue={() => {
          setEnded(null);
          void relay(to, relayWords(ended.limit));
        }}
      />
    ) : (
      <NoRelayCard limit={ended.limit} onSettings={toSettings} />
    );
  } else if (warning && warning.chatId === chatId && vendor) {
    card = (
      <LimitWarningCard
        vendor={vendor}
        limit={warning.limit}
        next={next}
        onKeep={() => setWarning(null)}
        onMove={() => moveNow(warning.limit)}
      />
    );
  }
  return { meter, card };
}
