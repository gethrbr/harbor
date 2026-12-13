/**
 * What Harbor did in one chat, in a few quiet words for the chat's header:
 * "Rules sent 3 times · 1 stop · 1 learned". Read only from what the page
 * already holds: the list's recall counts (`delivery`) and the open chat's
 * `learned` and `blocked`. Nothing new is fetched.
 *
 * It says "sent N times", not "N rules": the recall log counts sends, not
 * the rules in each, so a rule count would be a guess.
 */
import type { ThreadBlock, ThreadDelivery, ThreadLearning } from "./model";

function count(value: number, one: string, many: string): string {
  return `${value.toLocaleString("en-US")} ${value === 1 ? one : many}`;
}

/** The header's figure, or null when Harbor did nothing it can count here. */
export function chatTally(
  delivery: ThreadDelivery,
  learned: readonly ThreadLearning[] | null | undefined,
  blocked: readonly ThreadBlock[] | undefined,
): string | null {
  const sends = delivery.start + delivery.updates + delivery.afterCompact;
  const stops = blocked?.length ?? 0;
  // An undone learning was taken back: nothing was learned.
  const kept = (learned ?? []).filter(
    (learning) => learning.status !== "dismissed",
  ).length;
  const parts: string[] = [];
  if (sends > 0) {
    parts.push(`Rules sent ${sends === 1 ? "once" : `${sends} times`}`);
  }
  if (stops > 0) parts.push(count(stops, "stop", "stops"));
  if (kept > 0) parts.push(`${kept.toLocaleString("en-US")} learned`);
  return parts.length > 0 ? parts.join(" · ") : null;
}
