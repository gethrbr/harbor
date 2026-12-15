// Whether a run ended because its agent ran out of its plan's usage: the page then moves
// the chat to the next agent in the person's order (the limit relay).
//
// Two ways to tell. Claude Code says so outright: a `rate_limit_event` whose
// `rate_limit_info.status` is `rejected` (agent-plan.ts reads the same line for the
// meter). Every agent also says it in the words it ends with, which differ per agent:
//
// - Claude Code: "Claude AI usage limit reached|1765900800", "You've hit your limit ·
//   resets 4pm (Europe/London)", "5-hour limit reached ∙ resets 4pm".
// - Codex: "You've hit your usage limit. Upgrade to Pro (...) or try again in 2 hours 5
//   minutes.", "stream error: exceeded retry limit, last status: 429 Too Many Requests".
// - Gemini CLI: "Quota exceeded for quota metric 'Gemini 2.5 Pro Requests' ...",
//   "RESOURCE_EXHAUSTED", "You have exhausted your daily quota on this model."
// - Cursor, Copilot, OpenCode: "You've hit your usage limit", "you have been
//   rate-limited", "You have exceeded your premium requests allowance", "Rate limit
//   exceeded", "insufficient_quota".
//
// A full context ("Context limit reached", "Prompt is too long") is not a usage limit:
// another agent would not help, so it is left out.

import type { AgentPlanUsage, RunLimit } from './bridge.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Words an agent ends with when its plan or quota ran out. */
const LIMIT_WORDS: readonly RegExp[] = [
  /usage limit/i,
  /limit reached/i,
  /reached (?:your|the|its) [\w\s-]*limit/i,
  /hit (?:your|the|its) [\w\s-]*limit/i,
  /\b\d+-hour limit\b/i,
  /\bweekly limit\b/i,
  /rate[\s_-]?limit/i,
  /\bquota\b/i,
  /resource[\s_]exhausted/i,
  /exhausted your/i,
  /too many requests/i,
  /premium requests?[\w\s]*(?:allowance|exceeded|limit)/i,
  /\bresets? at\b/i,
];

/** A full context window: another agent's plan would not help. */
const CONTEXT_WORDS = /context (?:limit|window|length)|prompt is too long|max(?:imum)?[\s_]tokens/i;

/** Claude Code's window names, as the meter labels them (agent-plan.ts). */
const WINDOW_LABELS: Readonly<Record<string, string>> = {
  five_hour: '5-hour limit',
  seven_day: 'Weekly limit',
  seven_day_opus: 'Weekly limit',
  seven_day_sonnet: 'Weekly limit',
};

/** True when the end words say the agent's usage ran out. */
export function saysLimit(errorText: string | undefined): boolean {
  if (errorText === undefined || errorText.trim() === '') return false;
  if (CONTEXT_WORDS.test(errorText)) return false;
  return LIMIT_WORDS.some((words) => words.test(errorText));
}

/** True when Claude Code's `rate_limit_info` refused the request, with no overage to go on. */
export function isRejected(info: unknown): boolean {
  if (!isObject(info) || info['status'] !== 'rejected') return false;
  const overage = info['overageStatus'];
  return overage !== 'allowed' && overage !== 'allowed_warning';
}

const isoOfSeconds = (seconds: unknown): string | undefined =>
  finite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : undefined;

/** "Claude AI usage limit reached|1765900800": the old end line carries the reset in Unix seconds. */
function resetInWords(errorText: string | undefined): string | undefined {
  const match = /limit reached\|(\d{9,11})\b/i.exec(errorText ?? '');
  return match?.[1] === undefined ? undefined : isoOfSeconds(Number(match[1]));
}

/** The window the newest reading says is out (or the fullest one), for its reset and name. */
function fullestWindow(plan: AgentPlanUsage | null | undefined, now: Date): { resetsAt?: string; label?: string } {
  const open = (plan?.limits ?? []).filter((limit) => limit.resetsAt === null || Date.parse(limit.resetsAt) > now.getTime());
  const out = open.filter((limit) => limit.usedPercent >= 100);
  const pool = out.length > 0 ? out : open;
  const fullest = [...pool].sort((a, b) => b.usedPercent - a.usedPercent)[0];
  if (fullest === undefined) return {};
  return { label: fullest.label, ...(fullest.resetsAt === null ? {} : { resetsAt: fullest.resetsAt }) };
}

/**
 * Whether a run that ended with `errorText` ended on its agent's usage limit, and when
 * that limit resets when it is known. `lastRateLimit` is the newest Claude Code
 * `rate_limit_info` the run saw (or undefined); `plan` the newest kept reading for the
 * agent. Null when the run ended for any other reason.
 */
export function limitEndOf(
  vendor: string,
  errorText: string | undefined,
  lastRateLimit: unknown,
  plan?: AgentPlanUsage | null,
  now: Date = new Date()
): RunLimit | null {
  const rejected = isRejected(lastRateLimit);
  if (!rejected && !saysLimit(errorText)) return null;
  const info = rejected && isObject(lastRateLimit) ? lastRateLimit : null;
  const fromEvent = info === null ? undefined : isoOfSeconds(info['resetsAt']);
  const eventLabel = info === null ? undefined : WINDOW_LABELS[String(info['rateLimitType'])];
  const read = fullestWindow(plan, now);
  const resetsAt = fromEvent ?? resetInWords(errorText) ?? read.resetsAt;
  const label = eventLabel ?? read.label;
  return { vendor, ...(resetsAt === undefined ? {} : { resetsAt }), ...(label === undefined ? {} : { label }) };
}

/** What a run made to end on a limit for a dev test (`HARBOR_FAKE_LIMIT`) ends with; `account` is the added one it ran on. */
export function fakeLimitEnd(vendor: string, now: Date = new Date(), account?: string): { error: string; limit: RunLimit } {
  const resetsAt = new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString();
  return {
    error: 'Usage limit reached (a test end, HARBOR_FAKE_LIMIT).',
    limit: { vendor, resetsAt, label: '5-hour limit', ...(account === undefined ? {} : { account }) },
  };
}
