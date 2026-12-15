/**
 * The person's plan as the agent's newest run on this computer reported it:
 * how it signs in and its 5-hour and weekly limits (Claude Code only today).
 * The desktop app keeps the newest reading across restarts (`agentPlan`), and
 * a run says a new one as it comes (`agent-plan` events, `notePlan`), so the
 * Thread panel's limit rows move while the agent works.
 */
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { type AgentPlanUsage, threadsBridge } from "./model";

const plans = new Map<string, AgentPlanUsage>();
/** The agents whose kept reading was asked for already. */
const asked = new Set<string>();
const watchers = new Set<() => void>();
let version = 0;

function changed(): void {
  version += 1;
  for (const watcher of watchers) watcher();
}

/** A reading a run reported: it replaces an older one for its agent. */
export function notePlan(plan: AgentPlanUsage): void {
  const before = plans.get(plan.vendor);
  if (before && Date.parse(before.at) > Date.parse(plan.at)) return;
  plans.set(plan.vendor, plan);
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

/** Ask the app once for the reading it kept for `vendor`. */
function askKept(vendor: string): void {
  if (asked.has(vendor)) return;
  const read = threadsBridge()?.agentPlan;
  if (!read) return;
  asked.add(vendor);
  read(vendor)
    .then((plan) => {
      if (plan) notePlan(plan);
    })
    // An app that cannot say leaves the chat's own reading as it is.
    .catch(() => asked.delete(vendor));
}

/** The newest reading of an agent's plan, or null while none is known. */
export function useLivePlan(vendor: string): AgentPlanUsage | null {
  useSyncExternalStore(
    watch,
    () => version,
    () => 0,
  );
  useEffect(() => askKept(vendor), [vendor]);
  return plans.get(vendor) ?? null;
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

/** The newest reading of each of `vendors` that has one, by vendor. */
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
