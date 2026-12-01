// `harbor guardrails`: the Guardrails page in the terminal. List with each
// rule's catches, change what a rule does, delete one.
//
// Adding a guardrail is done on the page: a rule is a structured
// matcher (program, flags, paths), not a sentence, and the page's form is
// what builds one safely. `harbor check` tests a command against them.

import { listSpaces } from '../api.js';
import {
  deleteGuardrail,
  guardrailCatches,
  listGuardrails,
  setGuardrailMode,
  SETTABLE_MODES,
  signedInSession,
  type GuardrailMode,
  type SettableMode,
} from '../console-api.js';
import { capped, ConsoleUsageError, count, findById, oneLine, plural, shortId, spaceLabel } from '../console-format.js';
import { confirmed } from '../console-prompt.js';
import type { Endpoints } from '../endpoints.js';
import { printable } from '../printable.js';
import type { SpacePromptIo } from '../space-choice.js';

export const GUARDRAILS_ACTIONS = ['list', 'mode', 'rm'] as const;
export type GuardrailsAction = (typeof GUARDRAILS_ACTIONS)[number];

export const GUARDRAILS_USAGE = [
  'harbor guardrails                    list them, with how often each caught something',
  'harbor guardrails mode <id> observe  only count what it would catch',
  'harbor guardrails mode <id> hold     ask you before the agent goes on',
  'harbor guardrails mode <id> block    stop the agent',
  'harbor guardrails rm <id>            delete it',
].join('\n');

/** What each mode does, in the words the list prints. */
const MODE_WORD: Record<GuardrailMode, string> = { BLOCK: 'blocks', HOLD: 'holds', WARN: 'warns', OBSERVE: 'observes' };

export interface GuardrailsOptions {
  readonly endpoints: Endpoints;
  readonly action: GuardrailsAction;
  readonly args: readonly string[];
  readonly interactive: boolean;
  readonly yes: boolean;
  readonly io?: SpacePromptIo;
}

export interface GuardrailLine {
  readonly id: string;
  readonly shortId: string;
  readonly title: string;
  readonly mode: GuardrailMode;
  readonly space: string;
  readonly catches: number;
}

export interface GuardrailsResult {
  readonly action: GuardrailsAction;
  readonly rows: readonly GuardrailLine[];
  readonly done: string | null;
}

export async function runGuardrails(opts: GuardrailsOptions): Promise<GuardrailsResult> {
  const session = await signedInSession(opts.endpoints);
  const [rules, spaces] = await Promise.all([
    listGuardrails(session),
    listSpaces(session.apiUrl, session.token, session.workspaceId),
  ]);
  const base = { action: opts.action, rows: [], done: null };
  const pick = (id: string | undefined, usage: string) => {
    if (!id) throw new ConsoleUsageError(usage);
    return findById(rules, id, 'guardrail', 'harbor guardrails');
  };

  switch (opts.action) {
    case 'list': {
      const catches = await guardrailCatches(session);
      return {
        ...base,
        rows: rules.map((g) => ({
          id: g.id,
          shortId: shortId(g.id),
          title: g.title,
          mode: g.mode,
          space: spaceLabel(g.spaceId, spaces),
          catches: catches.get(g.matcher?.id) ?? 0,
        })),
      };
    }
    case 'mode': {
      const usage = 'harbor guardrails mode <id> observe|hold|block';
      const rule = pick(opts.args[0], usage);
      const mode = (opts.args[1] ?? '').toUpperCase();
      if (!(SETTABLE_MODES as readonly string[]).includes(mode)) throw new ConsoleUsageError(usage);
      await setGuardrailMode(session, rule.id, mode as SettableMode);
      return {
        ...base,
        done: `"${rule.title}" now ${MODE_WORD[mode as SettableMode]}. Agents' hooks pick it up on their next check-in.`,
      };
    }
    case 'rm': {
      const rule = pick(opts.args[0], 'harbor guardrails rm <id>');
      const go = await confirmed(
        opts,
        `Delete the guardrail "${printable(rule.title)}"? It cannot be brought back. To stop it without deleting it: harbor guardrails mode ${shortId(rule.id)} observe.`,
        `harbor guardrails rm ${shortId(rule.id)}`
      );
      if (!go) return { ...base, done: `Kept "${rule.title}".` };
      await deleteGuardrail(session, rule.id);
      return { ...base, done: `Deleted "${rule.title}".` };
    }
  }
}

export function renderGuardrails(result: GuardrailsResult, options: { readonly all?: boolean } = {}): string {
  if (result.done !== null) return printable(result.done);
  if (result.rows.length === 0) return 'No guardrails yet. Add one, or pick from the suggestions, on the Guardrails page: harbor open';
  const byMode = (['BLOCK', 'HOLD', 'WARN', 'OBSERVE'] as const)
    .map((mode) => [mode, result.rows.filter((r) => r.mode === mode).length] as const)
    .filter(([, n]) => n > 0)
    .map(([mode, n]) => `${count(n)} ${MODE_WORD[mode]}`)
    .join(', ');
  const { shown, more } = capped(result.rows, options.all === true, 'Strictest first');
  const spaceWidth = Math.min(16, Math.max(...shown.map((r) => r.space.length)));
  const catchWidth = Math.max(...shown.map((r) => count(r.catches).length));
  const lines = shown.map(
    (r) =>
      `  ${r.shortId}  ${MODE_WORD[r.mode].padEnd(8)}  ${oneLine(r.space, 16).padEnd(spaceWidth)}  ${count(r.catches).padStart(catchWidth)} caught  ${oneLine(r.title, 56)}`
  );
  return [
    `${plural(result.rows.length, 'guardrail')}: ${byMode}.`,
    '',
    ...lines,
    ...(more === null ? [] : [more]),
    '',
    'Change one:  harbor guardrails mode <id> observe|hold|block   Delete:  harbor guardrails rm <id>',
  ].join('\n');
}
