// `harbor check --turn <session id> [--cwd <dir>] [--json]`
//
// The turn check for an agent whose own Stop hook cannot send it back: Harbor Code runs Codex
// as `codex exec`, whose Stop hook gives no way to continue (`codexHeadless`). After such a
// turn the app asks this, and when an armed rule was broken it sends the agent one follow-up
// turn with the note this prints. The same check and the same once-only latch as the Stop
// hook (`hooks/_turn-check.mjs`), so a turn is never sent back twice whichever asks first.
//
// Local only: it reads the chat's transcript and this machine's rules, and writes the
// `sent-back` row and the latch the hook would.

// @ts-expect-error - a plain `.mjs` hook module with no types, typed by the interfaces below.
// prettier-ignore
import * as untypedTurnCheck from '../../hooks/_turn-check.mjs';

import { ConsoleUsageError } from '../console-format.js';
import { effectiveOrigin } from '../origin.js';
import { printable } from '../printable.js';
import { readSyncedConfig } from '../state.js';
import { threadTranscript, validThreadId, type ThreadOptions } from './thread.js';

/** One armed rule the turn broke. */
export interface TurnBreak {
  readonly ruleId: string;
  readonly guardrailId: string | null;
  /** The rule in its own words (a synced rule's title). */
  readonly rule: string;
  readonly mode: 'hold' | 'block';
  readonly via: 'command' | 'file';
  /** The command, or `Edit <path>` / `Write <path>`, that broke it. */
  readonly subject: string;
  /** A rule of the repo's Space rather than the workspace's. */
  readonly space: boolean;
}

export interface TurnCheckResult {
  /** Newly sent back: empty when the turn broke nothing, or only what was sent back before. */
  readonly breaks: readonly TurnBreak[];
  /** What the agent is told in its follow-up turn, or null when nothing is sent back. */
  readonly followUp: string | null;
  /** The person's line ("Harbor sent it back: ..."), or null. */
  readonly notice: string | null;
}

interface TurnCheckModule {
  sendBackOnce(turn: { sessionId: string; cwd: string; originUrl: string; transcriptPath: string }): TurnBreak[];
  sentBackReason(breaks: readonly TurnBreak[]): string;
  sentBackNotice(breaks: readonly TurnBreak[]): string;
}

const turnCheck = untypedTurnCheck as TurnCheckModule;

const NOTHING: TurnCheckResult = { breaks: [], followUp: null, notice: null };

/**
 * Check the last turn of chat `sessionId`, run in `cwd`, and record what is sent back.
 * A folder Harbor does not follow, or a chat with no transcript here, checks nothing.
 */
export async function runTurnCheck(opts: {
  readonly cwd: string;
  readonly sessionId: string;
  readonly thread?: ThreadOptions;
}): Promise<TurnCheckResult> {
  if (!validThreadId(opts.sessionId)) {
    throw new ConsoleUsageError('Name the chat to check: harbor check --turn <session id>');
  }
  const config = await readSyncedConfig();
  const originUrl = effectiveOrigin(opts.cwd, config?.origins ?? []);
  if (originUrl === '' || !(config?.origins ?? []).includes(originUrl)) return NOTHING;
  const found = await threadTranscript(opts.sessionId, opts.thread ?? {});
  if (found === null) return NOTHING;
  const breaks = turnCheck.sendBackOnce({ sessionId: opts.sessionId, cwd: opts.cwd, originUrl, transcriptPath: found.transcript });
  if (breaks.length === 0) return NOTHING;
  return { breaks, followUp: turnCheck.sentBackReason(breaks), notice: turnCheck.sentBackNotice(breaks) };
}

export function renderTurnCheck(result: TurnCheckResult): string {
  if (result.breaks.length === 0) return 'This turn broke no armed rule that was not sent back already.';
  return [printable(result.notice ?? ''), '', ...result.breaks.map((b) => `  ${printable(b.ruleId)} (${b.mode}): ${printable(b.subject)}`)].join('\n');
}
