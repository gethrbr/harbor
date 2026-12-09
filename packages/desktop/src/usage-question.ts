/**
 * The usage-count question, on the app's first open: once per machine, and never
 * again once answered here or in the terminal (`harbor local` asks too). The answer
 * is saved by the CLI (`harbor telemetry on|off`), so both read one setting.
 */
import type { UsageCount } from './bridge.js';

/** Mirrors the CLI's `USAGE_QUESTION` and `USAGE_DOCS_URL` (`cli/src/telemetry.ts`). */
export const USAGE_QUESTION = 'Send an anonymous weekly count to help Harbor?';
export const USAGE_DOCS_URL = 'https://github.com/gethrbr/harbor#what-harbor-sends';

export const USAGE_DETAIL =
  'Once a week: a random id, the Harbor version and OS, which agents are connected, and how many ' +
  'sessions Harbor helped. Nothing else: no names, paths, repos or rules. ' +
  `Change it any time in Settings, or with harbor telemetry off. ${USAGE_DOCS_URL}`;

/** The buttons, No first: it is the default and what Escape picks. */
export const USAGE_BUTTONS = ['No', 'Yes'] as const;

export interface UsageQuestionDeps {
  readonly read: () => Promise<UsageCount>;
  readonly set: (on: boolean) => Promise<UsageCount>;
  /** Shows the question; answers the index of the button pressed. */
  readonly ask: (options: {
    message: string;
    detail: string;
    buttons: string[];
    defaultId: number;
    cancelId: number;
  }) => Promise<number>;
  readonly env: NodeJS.ProcessEnv;
}

export type UsageQuestionResult = 'yes' | 'no' | 'not-asked';

/**
 * Ask when nobody has answered yet. Not in CI, and not when an env variable turns the
 * count off (`blockedBy: 'env'`). A failure to read or save means "ask next open".
 */
export async function askUsageOnce(deps: UsageQuestionDeps): Promise<UsageQuestionResult> {
  const ci = deps.env['CI'];
  if (ci !== undefined && ci !== '' && ci !== '0' && ci.toLowerCase() !== 'false') return 'not-asked';
  let usage: UsageCount;
  try {
    usage = await deps.read();
  } catch {
    return 'not-asked';
  }
  if (usage.asked || usage.blockedBy === 'env') return 'not-asked';
  const pressed = await deps.ask({
    message: USAGE_QUESTION,
    detail: USAGE_DETAIL,
    buttons: [...USAGE_BUTTONS],
    defaultId: 0,
    cancelId: 0,
  });
  const yes = USAGE_BUTTONS[pressed] === 'Yes';
  try {
    await deps.set(yes);
  } catch {
    return 'not-asked';
  }
  return yes ? 'yes' : 'no';
}
