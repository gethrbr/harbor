/**
 * The person's plan as the agent's newest run on this computer reported it:
 * how it signs in and its 5-hour and weekly limits (Claude Code only today).
 * The desktop app keeps the newest reading across restarts (`agentPlan`), and
 * a run says a new one as it comes (`agent-plan` events, `notePlan`), so the
 * Thread panel's limit rows move while the agent works.
 *
 * Readings are kept per agent and account, under `planKey` ("claude" for the
 * default account, "claude:work" for an added one).
 */
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { DEFAULT_ACCOUNT, fromPlanKey, planKey } from "./agent-accounts";
import { type AgentPlanUsage, type PlanLimit, threadsBridge } from "./model";

const plans = new Map<string, AgentPlanUsage>();
/** The agents whose kept reading was asked for already. */
const asked = new Set<string>();
const watchers = new Set<() => void>();
let version = 0;

function changed(): void {
  version += 1;
  for (const watcher of watchers) watcher();
}

/** A reading a run reported: it replaces an older one for its agent and account. */
export function notePlan(plan: AgentPlanUsage): void {
  const key = planKey(plan.vendor, plan.account);
  const before = plans.get(key);
  if (before && Date.parse(before.at) > Date.parse(plan.at)) return;
  plans.set(key, plan);
  changed();
}

/**
 * Windows a chat recorded itself (Codex keeps them in its own chat file), as
 * the reading of the account it ran on, when they say something new.
 */
export function noteChatLimits(
  vendor: string,
  account: string,
  limits: readonly PlanLimit[],
): void {
  if (limits.length === 0) return;
  const key = planKey(vendor, account);
  const before = plans.get(key);
  if (before && JSON.stringify(before.limits) === JSON.stringify(limits)) {
    return;
  }
  plans.set(key, {
    vendor,
    ...(account === DEFAULT_ACCOUNT ? {} : { account }),
    billing: before?.billing ?? null,
    limits,
    at: new Date().toISOString(),
  });
  changed();
}

/** Forget every reading: for tests. */
export function resetPlans(): void {
  plans.clear();
  asked.clear();
  changed();
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}

/** Ask the app once for the reading it kept under `key` (an agent, and its account). */
function askKept(key: string): void {
  if (asked.has(key)) return;
  const read = threadsBridge()?.agentPlan;
  if (!read) return;
  asked.add(key);
  const { vendor, account } = fromPlanKey(key);
  (account === DEFAULT_ACCOUNT ? read(vendor) : read(vendor, account))
    .then((plan) => {
      if (plan) notePlan(plan);
    })
    // An app that cannot say leaves the chat's own reading as it is.
    .catch(() => asked.delete(key));
}

/**
 * Ask the app again for one agent's reading: for an agent whose runs do not say
 * their limits (Antigravity: the app asks `agy usage`), once an answer ended.
 */
export function refreshPlan(vendor: string, account?: string): void {
  const key = planKey(vendor, account);
  asked.delete(key);
  askKept(key);
}

/** The newest reading of an agent's plan (an account's when given), or null while none is known. */
export function useLivePlan(
  vendor: string,
  account?: string,
): AgentPlanUsage | null {
  useSyncExternalStore(
    watch,
    () => version,
    () => 0,
  );
  const key = planKey(vendor, account);
  useEffect(() => askKept(key), [key]);
  return plans.get(key) ?? null;
}

/** The readings kept for the comma-joined `key`, as of version `at`. */
function readingsOf(key: string, at: number): Map<string, AgentPlanUsage> {
  const found = new Map<string, AgentPlanUsage>();
  if (at < 0) return found;
  for (const vendor of key.split(",")) {
    const plan = plans.get(vendor);
    if (plan) found.set(vendor, plan);
  }
  return found;
}

/** The newest reading of each of `vendors` (plan keys: an agent, or an agent and account) that has one, by key. */
export function useLivePlans(
  vendors: readonly string[],
): ReadonlyMap<string, AgentPlanUsage> {
  // Read on every change of any reading: a new map each time one changes.
  const seen = useSyncExternalStore(
    watch,
    () => version,
    () => 0,
  );
  const key = vendors.join(",");
  useEffect(() => {
    for (const vendor of key.split(",")) if (vendor) askKept(vendor);
  }, [key]);
  return useMemo(() => readingsOf(key, seen), [key, seen]);
}
