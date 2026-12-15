// The agents the Threads page runs beyond Claude Code and Codex, by the vendor id a thread carries.

import { ANTIGRAVITY_RUNNER } from './antigravity.js';
import { COPILOT_RUNNER } from './copilot.js';
import { CURSOR_RUNNER } from './cursor.js';
import { GEMINI_RUNNER } from './gemini.js';
import { OPENCODE_RUNNER } from './opencode.js';
import type { Runner } from './shared.js';

export type { Runner, RunnerEvent, RunnerReader } from './shared.js';

export const RUNNERS: Readonly<Record<string, Runner>> = {
  cursor: CURSOR_RUNNER,
  copilot: COPILOT_RUNNER,
  gemini: GEMINI_RUNNER,
  opencode: OPENCODE_RUNNER,
  antigravity: ANTIGRAVITY_RUNNER,
};
