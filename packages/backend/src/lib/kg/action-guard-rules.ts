/**
 * The workspace's rules that guard an action, read for the moment an agent is about to take it.
 *
 * Prompt words rarely find a rule like "do not spend model budget without the person's
 * explicit approval" (a task that costs money seldom says "money"). So the CLI notices the
 * spending command itself (`_spend-command.mjs`) and asks this endpoint for the workspace's
 * rule about that action,
 * with a fixed query: the command never leaves the machine.
 *
 * Only rules that ask a person count. Recall on the action's own words also returns rules that
 * merely mention it ("every AI call path must ask the daily spend cap" is about code). A guard
 * names an approval word and who gives it, so that rule is out and "get the person's explicit
 * approval" is in.
 */

import {
  ACTION_GUARD_ACTIONS,
  type ActionGuardMode,
} from '@/lib/kg/action-guard-label';

/**
 * The actions a command check exists for: every action the label sweep can write
 * (`action-guard-label.ts`). The machine spots each one in the call itself.
 */
export const GUARDED_ACTIONS = ACTION_GUARD_ACTIONS;
export type GuardedAction = (typeof GUARDED_ACTIONS)[number];

const SPEND_KIND = 'AI';

/**
 * The fixed recall query for `spend`, used only until a workspace's first action-guard sweep
 * (`getActionRules`). Never the command, which stays on the machine.
 */
export const ACTION_QUERIES: Readonly<
  Pick<Record<GuardedAction, string>, 'spend'>
> = {
  spend:
    'About to run a command that spends ' +
    SPEND_KIND +
    ' model or API budget (an eval, a benchmark, an agent run, a judge): what must happen first?',
};

/** At most this many guards per answer: the person reads them in one approval prompt. */
export const MAX_ACTION_RULES = 2;

/** How long one workspace's answer is reused, so a burst of sessions costs one recall. */
export const ACTION_RULES_TTL_MS = 10 * 60 * 1000;

const APPROVAL =
  /\b(?:approv(?:al|e|ed)|go-?ahead|permission|consent|sign-?off|(?:an?|the|explicit|their|his|her|my|\w+'s)\s+(?:ok|okay|yes)|ok\s+first|ask(?:ing)?\s+(?:first|before|the\s+(?:person|user|human|owner))|confirm(?:ation)?\s+(?:first|before|with))\b/i;
const PERSON =
  /\b(?:person|person's|user|user's|human|owner|developer|member\s+[a-z]|me|my|you|your|lead|admin|founder|someone)\b/i;

/**
 * Whether a rule asks a person before acting: an approval word and someone who gives it.
 * Pure and exported for tests.
 */
export function asksThePerson(text: string): boolean {
  return APPROVAL.test(text) && PERSON.test(text);
}

export function isGuardedAction(value: unknown): value is GuardedAction {
  return (
    typeof value === 'string' &&
    (GUARDED_ACTIONS as readonly string[]).includes(value)
  );
}

/**
 * One rule served for an action. `mode` and `names` come from its label; a rule from the
 * spend fallback asks a person and names nothing. A `type`, not an interface, so it
 * satisfies the masker's `Record<string, unknown>` rows.
 */
export type ActionRule = {
  id: string;
  text: string;
  mode: ActionGuardMode;
  names: string[];
};

/** The guards among recalled atoms, in recall order, at most `MAX_ACTION_RULES`. */
export function pickActionRules(
  atoms: ReadonlyArray<{ id: string; body: string; kind: string }>
): ActionRule[] {
  return atoms
    .filter(
      (a) =>
        (a.kind === 'CONVENTION' || a.kind === 'PREFERENCE') &&
        asksThePerson(a.body)
    )
    .slice(0, MAX_ACTION_RULES)
    .map((a) => ({
      id: a.id,
      text: a.body.trim(),
      mode: 'ask' as const,
      names: [],
    }));
}
