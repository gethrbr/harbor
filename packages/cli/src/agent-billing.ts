// Whether a chat ran on the person's plan (Claude Max or Pro, a ChatGPT plan) or on an API
// key, and how much of the plan's usage limits it had used, so `harbor thread` never shows
// a list-price estimate as money spent. Reads no secret: only whether a field is there, or
// a field that names the sign-in kind.
//
// - Codex: a rollout's `token_count` events carry `rate_limits` (codex-rs protocol
//   `TokenCountEvent.rate_limits: Option<RateLimitSnapshot>`, with `primary` and `secondary`
//   `RateLimitWindow { used_percent, window_minutes, resets_at }`, `resets_at` in Unix
//   seconds; older Codex wrote `resets_in_seconds` instead, and a `plan_type` came later).
//   Codex fills the windows from the ChatGPT backend's `x-codex-*` headers, so a window or a
//   plan type in the rollout means that chat ran on a ChatGPT plan. Without one, Codex's
//   `$CODEX_HOME/auth.json` `auth_mode` says how Codex signs in now: `chatgpt` or `apikey`
//   (codex-rs `AuthDotJson.auth_mode`, `AuthMode` lowercase).
// - Claude Code: its transcripts record no sign-in kind and no limits (the `rate_limit_event`
//   and the init event's `apiKeySource` live only on `--output-format stream-json`). So the
//   sign-in comes from Claude Code's global config (`$CLAUDE_CONFIG_DIR/.claude.json`, else
//   `.claude.json` in the home folder): an `oauthAccount` there is a claude.ai sign-in, a
//   `primaryApiKey` a Console key. That is how Claude Code signs in now, not per chat.
// - Gemini CLI: its chat files record no sign-in, so it is read from its settings
//   (`geminiBilling`). GitHub Copilot CLI says it per model call (`isByok` on each
//   `session.usage_record`), read in `commands/thread-agents.ts` with its quota windows.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** How a chat's tokens were paid for: the person's plan, or per token on an API key. */
export type ThreadBilling = 'subscription' | 'api';

/** One usage-limit window of the person's plan, as the chat's newest count left it. */
export interface PlanLimit {
  /** The window in words: "5-hour limit", "Weekly limit". */
  readonly label: string;
  /** Percent of the window's allowance used. Can pass 100. */
  readonly usedPercent: number;
  /** The window's length in minutes, or null when the agent does not say. */
  readonly windowMinutes: number | null;
  /** When the window resets, ISO, or null when the agent does not say. */
  readonly resetsAt: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** A window's length in words. */
export function limitLabel(windowMinutes: number | null): string {
  if (windowMinutes === null || windowMinutes <= 0) return 'Usage limit';
  if (windowMinutes === 7 * 24 * 60) return 'Weekly limit';
  if (windowMinutes === 24 * 60) return 'Daily limit';
  if (windowMinutes % (24 * 60) === 0) return `${windowMinutes / (24 * 60)}-day limit`;
  if (windowMinutes % 60 === 0) return `${windowMinutes / 60}-hour limit`;
  return `${windowMinutes}-minute limit`;
}

/** One Codex `RateLimitWindow`, or null when it is not one. `at` is when the event was written. */
function codexWindow(value: unknown, at: string | null): PlanLimit | null {
  if (!isRecord(value) || !finite(value['used_percent'])) return null;
  const minutes = finite(value['window_minutes']) && value['window_minutes'] > 0 ? Math.round(value['window_minutes']) : null;
  let resetsAt: string | null = null;
  if (finite(value['resets_at']) && value['resets_at'] > 0) {
    resetsAt = new Date(value['resets_at'] * 1000).toISOString();
  } else if (finite(value['resets_in_seconds']) && value['resets_in_seconds'] >= 0 && at !== null) {
    const written = Date.parse(at);
    if (Number.isFinite(written)) resetsAt = new Date(written + value['resets_in_seconds'] * 1000).toISOString();
  }
  return { label: limitLabel(minutes), usedPercent: Math.max(0, Math.round(value['used_percent'] * 10) / 10), windowMinutes: minutes, resetsAt };
}

/** What one Codex `token_count` event's `rate_limits` says. */
export interface CodexRateLimits {
  /** The windows it carries, primary first. */
  readonly limits: readonly PlanLimit[];
  /** A window or a plan type: the ChatGPT backend answered, so the chat ran on a plan. */
  readonly onPlan: boolean;
  /** The snapshot is Codex's own limit (no `limit_id`, or `codex`), not a per-model one. */
  readonly main: boolean;
}

/** A Codex `rate_limits` value, or null when it is not one. */
export function codexRateLimits(value: unknown, at: string | null): CodexRateLimits | null {
  if (!isRecord(value)) return null;
  const limits = [codexWindow(value['primary'], at), codexWindow(value['secondary'], at)].filter((limit): limit is PlanLimit => limit !== null);
  const planType = typeof value['plan_type'] === 'string' && value['plan_type'] !== '';
  const id = value['limit_id'];
  return { limits, onPlan: limits.length > 0 || planType, main: id === undefined || id === null || id === 'codex' };
}

/** Where the agents keep their sign-in, honouring the same overrides the agents do. */
export interface BillingFiles {
  readonly claudeConfig: string;
  readonly codexAuth: string;
  /** Gemini CLI's user settings. Absent: `geminiBilling` is not asked. */
  readonly geminiSettings?: string;
}

export function billingFiles(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): BillingFiles {
  const claudeDir = env['CLAUDE_CONFIG_DIR']?.trim();
  const codexDir = env['CODEX_HOME']?.trim();
  const geminiHome = env['GEMINI_CLI_HOME']?.trim();
  return {
    claudeConfig: join(claudeDir ? claudeDir : home, '.claude.json'),
    codexAuth: join(codexDir ? codexDir : join(home, '.codex'), 'auth.json'),
    // `resolveGeminiPaths`: `$GEMINI_CLI_HOME/.gemini`, else the home folder's.
    geminiSettings: join(geminiHome ? geminiHome : home, '.gemini', 'settings.json'),
  };
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const isSet = (value: string | undefined): boolean => value !== undefined && value.trim() !== '';

/**
 * How Claude Code signs in now, or null when that cannot be told. Only field names are
 * looked at: never a token or key value.
 */
export async function claudeBilling(configFile: string, env: NodeJS.ProcessEnv = process.env): Promise<ThreadBilling | null> {
  // Bedrock, Vertex and Foundry bill the cloud account per token.
  if (['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some((name) => isSet(env[name]))) return 'api';
  const config = await readJson(configFile);
  const signedIn = isRecord(config?.['oauthAccount']) || isSet(env['CLAUDE_CODE_OAUTH_TOKEN']);
  const consoleKey = typeof config?.['primaryApiKey'] === 'string';
  const envKey = isSet(env['ANTHROPIC_API_KEY']);
  if (consoleKey) return 'api';
  if (signedIn && !envKey) return 'subscription';
  if (envKey && !signedIn) return 'api';
  // Both a plan sign-in and a key in the environment: which one a chat used depends on how it ran.
  return null;
}

/**
 * How Gemini CLI signs in now, or null when that cannot be told. A headless run takes
 * `security.auth.selectedType` from the user settings, else the environment
 * (`validateNonInteractiveAuth` and `getAuthTypeFromEnv` in the bundle of
 * @google/gemini-cli 0.72.1): `oauth-personal` (Sign in with Google: the account's own
 * quota or plan, not billed per token) is `subscription`; `gemini-api-key`, `vertex-ai`
 * and `gateway` bill per token, so `api`. Cloud Shell and the machine's own Google
 * credentials (`cloud-shell`, `compute-default-credentials`) are left unknown.
 */
export async function geminiBilling(settingsFile: string, env: NodeJS.ProcessEnv = process.env): Promise<ThreadBilling | null> {
  const settings = await readJson(settingsFile);
  const security = settings?.['security'];
  const auth = isRecord(security) ? security['auth'] : undefined;
  const selected = isRecord(auth) && typeof auth['selectedType'] === 'string' ? auth['selectedType'] : '';
  let kind = selected;
  if (kind === '') {
    if (env['GOOGLE_GENAI_USE_GCA'] === 'true') kind = 'oauth-personal';
    else if (env['GOOGLE_GENAI_USE_VERTEXAI'] === 'true') kind = 'vertex-ai';
    else if (isSet(env['GOOGLE_GEMINI_BASE_URL'])) kind = 'gateway';
    else if (isSet(env['GEMINI_API_KEY'])) kind = 'gemini-api-key';
  }
  if (kind === 'oauth-personal') return 'subscription';
  if (kind === 'gemini-api-key' || kind === 'vertex-ai' || kind === 'gateway') return 'api';
  return null;
}

/** How Codex signs in now, from `auth.json`'s `auth_mode` (or, in an older file, which field is there). */
export async function codexBilling(authFile: string): Promise<ThreadBilling | null> {
  const auth = await readJson(authFile);
  if (auth === null) return null;
  const mode = auth['auth_mode'];
  if (mode === 'apikey') return 'api';
  if (mode === 'chatgpt' || mode === 'chatgptAuthTokens') return 'subscription';
  if (typeof mode === 'string') return null;
  const key = auth['OPENAI_API_KEY'];
  if (typeof key === 'string' && key !== '') return 'api';
  return isRecord(auth['tokens']) ? 'subscription' : null;
}
