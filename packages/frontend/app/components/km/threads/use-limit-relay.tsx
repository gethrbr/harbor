/**
 * The limit relay on the Threads page: the meter by the box, the warning at
 * 90% once per chat, and what happens when a run ends because its agent ran
 * out. The same agent's other account comes first (the chat stays, only the
 * account changes), then the next agent in the order. With "Move it by
 * itself" the chat moves at once; with "Ask me first" a card offers it as one
 * click. The pure parts are in `limit-relay.ts`, the cards in `relay-cards.tsx`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useNavigate } from "react-router";

import {
  accountName,
  accountsOf,
  DEFAULT_ACCOUNT,
  planKey,
  useAgentAccounts,
} from "./agent-accounts";
import { useChatPrefs } from "./chat-prefs";
import { LimitMeter } from "./limit-meter";
import {
  accountRelayChoice,
  accountRelayWords,
  fullestLimit,
  markWarned,
  relayChoice,
  relayWords,
  shouldWarn,
} from "./limit-relay";
import { noteChatLimits, useLivePlans } from "./live-plan";
import {
  type AgentAccount,
  agentName,
  currentLimits,
  isWritableAgent,
  type PlanLimit,
  type RunLimit,
  type ThreadUsage,
} from "./model";
import { useAgentCatalog } from "./model-picker";
import {
  AccountOfferCard,
  LimitWarningCard,
  NoRelayCard,
  RelayOfferCard,
} from "./relay-cards";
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
  ranOut.set(planKey(limit.vendor, limit.account), {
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
  /** The account the box agent runs on in this chat (`agent-accounts.ts`). */
  account?: string;
  /** The answer in this chat now, or the last one. */
  run: LiveRun | null;
  /** Stop the running answer ("Move it now" while it works). */
  stop: () => void;
  /** Switch the chat to `vendor` and send `text` there, carrying the chat. */
  relay: (vendor: string, text: string) => Promise<boolean>;
  /** Run the chat on the same agent's `account` from now on, and send `text` there. */
  switchAccount?: (account: string, text: string) => Promise<boolean>;
}

/** Where a chat goes when its agent's account is out: another account of it, or another agent. */
type RelayTarget =
  | { kind: "account"; account: AgentAccount }
  | { kind: "agent"; vendor: string };

export interface LimitRelay {
  /** The meter for the box's property row, or null with no reading. */
  meter: React.ReactNode;
  /** A card for the chat's foot, or null. */
  card: React.ReactNode;
}

/** The open agent's windows: the chat's own reading first, else the newest run's on its account. */
function limitsOf(
  vendor: string | null,
  account: string,
  usage: Pick<ThreadUsage, "limits"> | null,
  readings: ReadonlyMap<string, { limits: readonly PlanLimit[] }>,
): readonly PlanLimit[] {
  if (!vendor) return [];
  const own = usage?.limits ?? [];
  return currentLimits({
    limits:
      own.length > 0
        ? own
        : (readings.get(planKey(vendor, account))?.limits ?? []),
  });
}

/** The reading keys of every account of each agent. */
function keysOf(
  vendors: readonly string[],
  all: readonly AgentAccount[],
): string[] {
  return vendors.flatMap((vendor) =>
    accountsOf(vendor, all).map((each) => planKey(vendor, each.id)),
  );
}

export function useLimitRelay(input: LimitRelayInput): LimitRelay {
  const { chatId, vendor, usage, run, stop, relay, switchAccount } = input;
  const account = input.account ?? DEFAULT_ACCOUNT;
  const allAccounts = useAgentAccounts();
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
  const askedKeys = useMemo(
    () => keysOf(asked, allAccounts),
    [asked, allAccounts],
  );
  const readings = useLivePlans(askedKeys);
  const limits = useMemo(
    () => limitsOf(vendor, account, usage, readings),
    [vendor, account, usage, readings],
  );
  const fullest = fullestLimit(limits);

  // A chat's own windows (Codex) are the reading of the account it ran on.
  useEffect(() => {
    if (vendor && usage?.limits && usage.limits.length > 0) {
      noteChatLimits(vendor, account, usage.limits);
    }
  }, [vendor, account, usage]);

  const known = useCallback((): Map<string, readonly PlanLimit[]> => {
    const out = new Map<string, readonly PlanLimit[]>();
    for (const [each, plan] of readings) out.set(each, plan.limits);
    for (const [each, gone] of ranOut) {
      out.set(each, [...(out.get(each) ?? []), gone]);
    }
    return out;
  }, [readings]);

  const nextFor = useCallback(
    (limited: string): string | null =>
      relayChoice({
        limited,
        order: prefs.relayOrder,
        installed,
        readings: known(),
      }),
    [known, prefs.relayOrder, installed],
  );

  /** The same agent's other account first, then the next agent in the order. */
  const targetFor = useCallback(
    (limited: string, from: string | undefined): RelayTarget | null => {
      const other = switchAccount
        ? accountRelayChoice({
            vendor: limited,
            ...(from ? { account: from } : {}),
            accounts: allAccounts,
            readings: known(),
          })
        : null;
      if (other) return { kind: "account", account: other };
      const to = nextFor(limited);
      return to ? { kind: "agent", vendor: to } : null;
    },
    [switchAccount, allAccounts, known, nextFor],
  );
  const next = vendor ? targetFor(vendor, account) : null;

  /** Move the chat: to the other account in the same chat, or to the next agent. */
  const moveTo = useCallback(
    (target: RelayTarget, limit: RunLimit, early = false): Promise<boolean> => {
      if (target.kind === "agent") {
        return relay(target.vendor, relayWords(limit, early));
      }
      if (!switchAccount) return Promise.resolve(false);
      const from = accountName(limit.vendor, limit.account, allAccounts);
      return switchAccount(
        target.account.id,
        accountRelayWords(limit, target.account.name, from, early),
      );
    },
    [relay, switchAccount, allAccounts],
  );

  const toSettings = useCallback(
    () => void navigate(RELAY_SETTINGS),
    [navigate],
  );

  // The warning: at 90% of the fullest window, once per chat and window. It
  // belongs to the agent and account it was raised for: once the chat has
  // moved on (a relay to Codex, the other account), it is not that agent's
  // warning any more.
  const [warning, setWarning] = useState<{
    chatId: string;
    vendor: string;
    account: string;
    limit: PlanLimit;
  } | null>(null);
  useEffect(() => {
    if (!chatId || !vendor || !fullest || !shouldWarn(chatId, fullest)) return;
    // Already out until it resets: "about 8% left" would be false.
    const out = ranOut.get(planKey(vendor, account));
    if (out && Date.parse(out.resetsAt ?? "") > Date.now()) return;
    markWarned(chatId, fullest);
    setWarning({ chatId, vendor, account, limit: fullest });
  }, [chatId, vendor, account, fullest]);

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
    // It ran out: the offer or the move replaces the warning that came before it.
    setWarning(null);
    const to = targetFor(limit.vendor, limit.account);
    if (!to || prefs.relayMode !== "auto") {
      setEnded({ chatId, limit });
      return;
    }
    // A move that could not be sent leaves the card, so the way on is still there.
    void moveTo(to, limit).then((sent) => {
      if (!sent) setEnded({ chatId, limit });
    });
  }, [chatId, limit, sentAt, targetFor, prefs.relayMode, moveTo]);

  // "Move it now" while the agent works: stopped first, moved once it has.
  const moveAfterStop = useRef<RunLimit | null>(null);
  const running = run?.running ?? false;
  useEffect(() => {
    const from = moveAfterStop.current;
    if (running || !from || !next) return;
    moveAfterStop.current = null;
    void moveTo(next, from, true);
  }, [running, next, moveTo]);

  const moveNow = (close: PlanLimit): void => {
    setWarning(null);
    if (!vendor || !next) return;
    const from: RunLimit = {
      vendor,
      label: close.label,
      ...(account === DEFAULT_ACCOUNT ? {} : { account }),
    };
    if (running) {
      moveAfterStop.current = from;
      stop();
      return;
    }
    void moveTo(next, from, true);
  };

  const meter =
    vendor && fullest ? (
      <LimitMeter
        vendor={vendor}
        account={account}
        limits={limits}
        installed={asked}
        onChangeOrder={toSettings}
        {...(chatId ? { chatId } : {})}
      />
    ) : null;

  let card: React.ReactNode = null;
  if (ended && ended.chatId === chatId) {
    const to = targetFor(ended.limit.vendor, ended.limit.account);
    const go = (): void => {
      if (!to) return;
      setEnded(null);
      void moveTo(to, ended.limit);
    };
    card =
      to?.kind === "account" ? (
        <AccountOfferCard
          limit={ended.limit}
          from={accountName(
            ended.limit.vendor,
            ended.limit.account,
            allAccounts,
          )}
          to={to.account.name}
          onContinue={go}
        />
      ) : to ? (
        <RelayOfferCard limit={ended.limit} next={to.vendor} onContinue={go} />
      ) : (
        <NoRelayCard limit={ended.limit} onSettings={toSettings} />
      );
  } else if (
    warning &&
    warning.chatId === chatId &&
    warning.vendor === vendor &&
    warning.account === account
  ) {
    card = (
      <LimitWarningCard
        vendor={warning.vendor}
        limit={warning.limit}
        next={
          next ? (next.kind === "agent" ? next.vendor : warning.vendor) : null
        }
        {...(next?.kind === "account"
          ? {
              nextName: `your other ${agentName(warning.vendor)} account (${next.account.name})`,
            }
          : {})}
        onKeep={() => setWarning(null)}
        onMove={() => moveNow(warning.limit)}
      />
    );
  }
  return { meter, card };
}
