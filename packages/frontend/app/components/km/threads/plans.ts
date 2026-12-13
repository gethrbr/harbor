/**
 * The plan a plan-mode answer ended with, by chat: the plan card under the
 * chat shows it with "Build this" and "Keep planning". Kept while the app is
 * open; the next message in the chat clears it.
 */
import { useSyncExternalStore } from "react";

export interface ProposedPlan {
  /** The plan's words. */
  text: string;
  /**
   * The plan came through the agent's own tool (Claude Code's ExitPlanMode),
   * so the chat's words do not show it: the card does.
   */
  fromTool: boolean;
  vendor: string;
}

/** "Build this" on a plan card: `detail` is the chat's id. */
export const BUILD_PLAN_EVENT = "harbor:build-plan";
/** The words "Build this" sends, in Edits. */
export const BUILD_WORDS = "Go ahead with the plan.";

const plans = new Map<string, ProposedPlan>();
const watchers = new Set<() => void>();
let version = 0;

function changed(): void {
  version += 1;
  for (const watcher of watchers) watcher();
}

export function setPlan(threadId: string, plan: ProposedPlan): void {
  plans.set(threadId, plan);
  changed();
}

export function clearPlan(threadId: string): void {
  if (plans.delete(threadId)) changed();
}

export function planFor(threadId: string): ProposedPlan | null {
  return plans.get(threadId) ?? null;
}

/** Forget every plan: for tests. */
export function resetPlans(): void {
  plans.clear();
  changed();
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}

export function usePlan(threadId: string | null): ProposedPlan | null {
  useSyncExternalStore(
    watch,
    () => version,
    () => 0,
  );
  return threadId ? planFor(threadId) : null;
}

/**
 * The plan a finished plan-mode answer proposed: the agent's own plan when it
 * handed one over, else its last words (an agent that plans in plain text).
 */
export function planOf(
  toolPlan: string | null,
  parts: readonly { kind: string; text?: string }[],
): { text: string; fromTool: boolean } | null {
  if (toolPlan && toolPlan.trim() !== "") {
    return { text: toolPlan.trim(), fromTool: true };
  }
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part.kind === "text" && part.text && part.text.trim() !== "") {
      return { text: part.text.trim(), fromTool: false };
    }
  }
  return null;
}
