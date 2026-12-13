// How many tokens a model can hold in one prompt (its context window), so `harbor thread`
// can say how full a chat's context is. Codex writes the window into its own rollout
// (`model_context_window` on each `token_count` event), and GitHub Copilot CLI writes it on
// each `session.usage_record` (`maxPromptTokens`), so this table is for Claude Code, whose
// transcripts name the model but not the window. Gemini CLI's own rule is below it.
//
// Windows as of 2026-12-11. Source: Anthropic's models overview
// (https://platform.claude.com/docs/en/about-claude/models/overview), cached 2026-11-03:
// every current Claude model has a 1M-token window except Claude Haiku 4.5 (200K). Older
// models (Claude 4.5 and before, Claude 3) had 200K, with 1M only behind the `[1m]`
// model suffix or a beta, which a transcript does not record.

/** The date the table below was last checked against its source. */
export const CONTEXT_WINDOWS_AS_OF = '2026-12-11';

const MILLION = 1_000_000;
const STANDARD = 200_000;

const WINDOWS: Readonly<Record<string, number>> = {
  'claude-fable-5-2': MILLION,
  'claude-mythos-5-2': MILLION,
  'claude-fable-5-1': MILLION,
  'claude-mythos-5-1': MILLION,
  'claude-fable-5': MILLION,
  'claude-opus-5-5': MILLION,
  'claude-opus-5': MILLION,
  'claude-opus-4-8': MILLION,
  'claude-opus-4-7': MILLION,
  'claude-opus-4-6': MILLION,
  'claude-sonnet-5-5': MILLION,
  'claude-sonnet-5': MILLION,
  'claude-sonnet-4-6': MILLION,
  'claude-haiku-5-5': MILLION,
  'claude-haiku-4-5': STANDARD,
};

/**
 * A Claude model's context window in tokens, from its id as Claude Code wrote it.
 * `[1m]` in the id (Claude Code's 1M-context choice) means 1M; a listed model, or its
 * dated snapshot, gets the table's figure; any other `claude-` id gets the standard
 * 200K. `largestPrompt`, the biggest prompt seen in the chat, lifts a 200K guess to 1M
 * when a prompt did not fit in 200K, since the chat must then have run on the 1M window.
 * Null for an id that is not a Claude model's.
 */
export function claudeContextWindow(model: string | null, largestPrompt = 0): number | null {
  if (model === null) return null;
  const id = model.trim().toLowerCase();
  if (id.includes('[1m]')) return MILLION;
  if (!id.startsWith('claude-')) return null;
  const dated = /^(.+)-\d{8}$/.exec(id);
  const window = WINDOWS[id] ?? (dated?.[1] !== undefined ? WINDOWS[dated[1]] : undefined) ?? STANDARD;
  return largestPrompt > window ? MILLION : window;
}

/** Gemini CLI's own window for every model but Gemma 4 (`DEFAULT_TOKEN_LIMIT`). */
const GEMINI_DEFAULT_WINDOW = 1_048_576;

/** Gemini CLI's window for the Gemma 4 models (`GEMMA_4_TOKEN_LIMIT`). */
const GEMMA_4_WINDOW = 256_000;

/**
 * The context window Gemini CLI itself counts a chat against, from the model id its chat
 * file names: `tokenLimit(model)` in Gemini CLI's `packages/core/src/core/tokenLimits.ts`
 * (bundle of @google/gemini-cli 0.72.1), 256,000 for `gemma-4-31b-it` and
 * `gemma-4-26b-a4b-it`, 1,048,576 for every other model. Null without a model.
 */
export function geminiContextWindow(model: string | null): number | null {
  if (model === null || model.trim() === '') return null;
  const id = model.trim().toLowerCase();
  return id === 'gemma-4-31b-it' || id === 'gemma-4-26b-a4b-it' ? GEMMA_4_WINDOW : GEMINI_DEFAULT_WINDOW;
}
