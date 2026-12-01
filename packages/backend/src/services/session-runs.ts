/**
 * Which session keys on a served window are agent runs, and which of those can
 * still report back. The one answer both `/insights` readers use
 * (`brain-impact.service.ts`, `loop-metrics.service.ts`).
 *
 * One Claude Code session can appear under two keys: the hook logs under
 * Claude Code's `session_id`, the `harbor_get_knowledge` tool under the MCP
 * connection's `Mcp-Session-Id`. Nothing joins them, so such a session would
 * count twice, and its uncited tool key would look silent. The fold counts
 * runs, it does not attribute: a tool key is a duplicate when the same user had
 * a hook session live at the same time. It can undercount (the floor direction).
 */

import { isCitationAskedAt } from '@/lib/kg/citation-return-leg';
import { citationPromptShownAt } from '@/services/session-citation.service';

/** The hook's surface: every Claude Code prompt, keyed on `session_id`. */
const HOOK_SURFACE = 'cli-hook';

/** The `harbor_get_knowledge` tool inside Claude Code, keyed per MCP connection. */
const CLAUDE_CODE_TOOL_SURFACE = 'claude-code';

/**
 * How long after a hook session's last lookup a tool call can still belong to
 * it. The hook fires on each PROMPT, and the tool is called inside the turn that
 * follows, which on a long task runs well past the prompt that started it.
 */
export const TOOL_AFTER_LAST_PROMPT_MS = 3 * 60 * 60 * 1000;

/** Clock skew between the hook's row and the tool's, which are two requests. */
export const TOOL_BEFORE_FIRST_PROMPT_MS = 5 * 60 * 1000;

/**
 * A served, unreported session whose last lookup is newer than this is still
 * RUNNING, not silent.
 *
 * A session reports when it ends (`SessionEnd`), or when the next session's
 * hook drains it after `DRAIN_IDLE_MS` (30 min, `cli/src/hooks/_shared.mjs`).
 * Two hours covers the drain plus the wait for another session to start. Before
 * this, the session a reader was using to read the page counted as "went silent".
 */
export const STILL_RUNNING_MS = 2 * 60 * 60 * 1000;

/** The row fields the fold reads. */
export interface RunRow {
  readonly sessionId: string | null;
  readonly userId: string | null;
  readonly surface: string | null;
  readonly occurredAt: Date;
}

interface Span {
  first: number;
  last: number;
  userId: string | null;
}

function spansBy(rows: readonly RunRow[], surface: string): Map<string, Span> {
  const spans = new Map<string, Span>();
  for (const row of rows) {
    if (row.surface !== surface || !row.sessionId) continue;
    const at = row.occurredAt.getTime();
    const span = spans.get(row.sessionId);
    if (!span) {
      spans.set(row.sessionId, { first: at, last: at, userId: row.userId });
      continue;
    }
    span.first = Math.min(span.first, at);
    span.last = Math.max(span.last, at);
    span.userId ??= row.userId;
  }
  return spans;
}

/**
 * The tool keys that are a second key for a hook session already counted.
 *
 * A key with no user is never folded: there is no one to match it against,
 * and guessing would merge two people's runs.
 */
export function findDuplicateToolKeys(rows: readonly RunRow[]): Set<string> {
  const hookByUser = new Map<string, Span[]>();
  for (const span of spansBy(rows, HOOK_SURFACE).values()) {
    if (!span.userId) continue;
    hookByUser.set(span.userId, [...(hookByUser.get(span.userId) ?? []), span]);
  }

  const duplicates = new Set<string>();
  for (const [key, tool] of spansBy(rows, CLAUDE_CODE_TOOL_SURFACE)) {
    if (!tool.userId) continue;
    const live = (hookByUser.get(tool.userId) ?? []).some(
      (hook) =>
        tool.last >= hook.first - TOOL_BEFORE_FIRST_PROMPT_MS &&
        tool.first <= hook.last + TOOL_AFTER_LAST_PROMPT_MS
    );
    if (live) duplicates.add(key);
  }
  return duplicates;
}

/**
 * Could this row's atoms have reached the numerator: both halves.
 *
 * A row is citable only if its surface has a return leg at that moment
 * (`isCitationAskedAt`) and its session was shown the line asking it to cite
 * (`citationPromptShownAt`). Numbering alone does not ask: a control arm can be
 * served `[#n]` prefixes it was never asked to name.
 *
 * One function, called from every accumulation pass, so `brain-impact.service.ts`
 * asks the same question when deciding which sessions could have gone silent.
 */
export function isCitableRow(row: {
  readonly surface: string | null;
  readonly sessionId: string | null;
  readonly occurredAt: Date;
}): boolean {
  return (
    isCitationAskedAt(row.surface, row.occurredAt) &&
    citationPromptShownAt(row.sessionId, row.occurredAt)
  );
}
