// Which hook events are missing, said in terms of what stops working.
//
// The reader of `doctor` lost recall; they do not know the agent's hook spec.
// So the report says "tool context is not wired", never "PostToolUse, PreToolUse".
// Event keys stay in the JSON and never appear in the sentence.
//
// One event can map to many features, and many events to one:
//   - `Pre`/`PostToolUse` are two arms of one script, so they share one label.
//   - `Stop` carries both capture and the served and cited report.

import type { AgentId } from './detect.js';

/** What the user loses when an event carries none of our commands. */
const FEATURE_BY_EVENT: Readonly<Record<string, readonly string[]>> = {
  UserPromptSubmit: ['recall'],
  // Since the report rides every turn's end, this hook mostly closes the
  // session; it still sends the report when the last turn's did not land.
  SessionEnd: ['the end-of-session report'],
  Stop: ['capture', 'the served and cited counts'],
  PostToolUse: ['tool context'],
  PreToolUse: ['tool context'],
  // Without it a compaction takes the Harbor context out of the session and
  // nothing puts it back.
  SessionStart: ['recall after a compaction'],
  // Claude Code and Codex spell it the same way.
  SubagentStart: ['recall in subagents'],
};

/**
 * Codex's map. It has no `SessionEnd`; its `Stop` loses what Claude's does, as
 * the served and cited report rides every host's `Stop` now.
 */
export const CODEX_FEATURE_BY_EVENT: Readonly<Record<string, readonly string[]>> = {
  ...FEATURE_BY_EVENT,
  // Codex's compaction event is `PostCompact`; Claude's is `SessionStart`.
  // Both spellings need a row because `missingFeatures` falls back to
  // printing the raw key. See `providers/codex.ts`.
  PostCompact: ['recall after a compaction'],
};

/**
 * Cursor's map. Its event names are camelCase and do not overlap Claude's, so it
 * does not spread Claude's map (the entries could never be looked up).
 *
 * Recall rides two events: `sessionStart` serves the turn-1 bundle and
 * `beforeSubmitPrompt` recalls on every prompt. A machine set up before Cursor's
 * prompt event could carry context has no `beforeSubmitPrompt` entry, and this
 * row tells it so (`providers/cursor.ts`).
 */
export const CURSOR_FEATURE_BY_EVENT: Readonly<Record<string, readonly string[]>> = {
  sessionStart: ['recall'],
  beforeSubmitPrompt: ['recall on every prompt'],
  // Cursor publishes `preCompact` and no `postCompact` (`providers/cursor.ts`).
  // Without it a compacted session never gets its turn-1 bundle back.
  preCompact: ['recall after a compaction'],
  sessionEnd: ['the end-of-session report'],
  stop: ['capture', 'the served and cited counts'],
  // The compaction repair needs both events here: `preCompact` writes the latch
  // and `postToolUse` is the only event that can carry a block back (`preToolUse`
  // speaks through `permission` alone). Losing either kills the repair.
  postToolUse: ['tool context', 'recall after a compaction'],
  preToolUse: ['tool context'],
  // Harbor Guard rule B: the one Cursor event that names an MCP call's server.
  beforeMCPExecution: ['approved MCP servers'],
};

/**
 * Copilot CLI's map. Its PascalCase events are Claude Code's spellings, so it
 * spreads Claude's, as Codex's does, plus the one Claude has no row for.
 */
export const COPILOT_FEATURE_BY_EVENT: Readonly<Record<string, readonly string[]>> = {
  ...FEATURE_BY_EVENT,
  // Copilot has no post-compaction event. `PreCompact` sets the latch the next
  // prompt's recall reads, so without it a compacted session loses the Harbor context.
  PreCompact: ['recall after a compaction'],
};

/**
 * Gemini CLI's map, in its own event names (`providers/gemini.ts`). `PreCompress` sets
 * the latch the next prompt's recall reads, as Copilot's `PreCompact` does.
 */
export const GEMINI_FEATURE_BY_EVENT: Readonly<Record<string, readonly string[]>> = {
  BeforeAgent: ['recall'],
  AfterAgent: ['capture', 'the served and cited counts'],
  SessionEnd: ['the end-of-session report'],
  PreCompress: ['recall after a compaction'],
  BeforeTool: ['guardrails'],
  AfterTool: ['tool context'],
};

/**
 * Why an agent cannot show the person the line its prompt hook writes (the receipt),
 * or `null` when it shows it.
 *
 * A `Record<AgentId, ...>` so a new agent is a compile error until someone
 * answers for it; `init` and `doctor` both read the answer.
 *
 * Keep in sync with `receiptCapable` in `hooks/_receipt.mjs`, which decides whether the
 * line is sent at all.
 */
export const RECEIPT_GAP: Readonly<Record<AgentId, string | null>> = {
  claude: null,
  codex: null,
  // Its `sessionStart` runner reads `env` and `additional_context` and discards
  // `user_message`. See `_receipt.mjs`.
  cursor: 'its session-start hook discards the message',
  // Its hooks reference documents no channel to the person on any event.
  copilot: 'its hooks have no way to show the person a line',
  // `systemMessage` on BeforeAgent is shown to the person (Gemini hooks reference).
  gemini: null,
  // A plugin speaks to the model and the event bus only; no hook output reaches the person.
  opencode: 'its plugins have no way to show the person a line',
  // Its documented line for the person (`metadata.user_markdown`) is unproven, and its strict
  // parser would drop the recall beside a key it refuses. See `_receipt.mjs`.
  antigravity: 'Harbor does not send it the line yet',
};

/** `['a','b','c']` → `"a, b and c"`. */
export function joinWords(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? '';
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]!}`;
}

/**
 * The features lost to a set of unregistered events, de-duplicated and in
 * the order the events were declared.
 *
 * Falls back to the raw event key for anything unmapped, so a new event prints
 * something odd rather than vanishing from the report.
 */
export function missingFeatures(
  missing: readonly string[],
  features: Readonly<Record<string, readonly string[]>> = FEATURE_BY_EVENT
): readonly string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const event of missing) {
    for (const name of features[event] ?? [event]) {
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

/**
 * `"3 of 5 events registered - capture and tool context are not wired"`.
 *
 * Both halves on purpose: the fraction can be re-checked against the person's
 * own config, and the clause says what it costs them.
 */
export function describePartialHooks(
  covered: number,
  total: number,
  missing: readonly string[],
  features?: Readonly<Record<string, readonly string[]>>
): string {
  // The verb agrees with the feature count, not the event count.
  const names = missingFeatures(missing, features);
  const verb = names.length === 1 ? 'is' : 'are';
  return `${covered} of ${total} events registered: ${joinWords(names)} ${verb} not wired`;
}
