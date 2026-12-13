/**
 * The models picked last, kept on this computer so the model picker can put
 * them first. Newest first, one entry per agent and model, five at most.
 * `model` null is the agent's own default.
 */

const KEY = "harbor.threads.recentModels";
const MAX = 5;

export interface RecentModel {
  vendor: string;
  model: string | null;
}

function isRecent(value: unknown): value is RecentModel {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.vendor === "string" &&
    (entry.model === null || typeof entry.model === "string")
  );
}

/** The models picked last, newest first; empty when none or unreadable. */
export function readRecentModels(): RecentModel[] {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isRecent).slice(0, MAX) : [];
  } catch {
    // A private window or a hand-edited value: start the list over.
    return [];
  }
}

/** Puts a pick at the front of the list and returns the new list. */
export function rememberModel(pick: RecentModel): RecentModel[] {
  const next = [
    pick,
    ...readRecentModels().filter(
      (entry) => entry.vendor !== pick.vendor || entry.model !== pick.model,
    ),
  ].slice(0, MAX);
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Storage full or off: the picker still works, only without the order.
  }
  return next;
}
