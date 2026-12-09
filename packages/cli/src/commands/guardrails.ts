// `harbor guardrails`: the Guardrails page in the terminal. List with each
// rule's catches, change what a rule does, delete one, and add one: by hand,
// from the library, from the suggestions (including the commands your agents
// ran though a rule says not to), and the approved MCP servers list.
//
// Every write goes to the routes the page uses, and the server decides what
// a typed command catches (`commandMatcher`), which names an approved server
// takes and which commands ran against a rule, so the page and this command
// never disagree. `harbor check` tests a command against the rules.

import { ApiError, listSpaces } from '../api.js';
import {
  acceptGuardrails,
  approvedServers,
  createGuardrail,
  createGuardrailFromDraft,
  deleteGuardrail,
  dismissGuardrailSuggestion,
  draftGuardrailFromRule,
  draftGuardrailIntent,
  draftGuardrailSuggestions,
  editApprovedServers,
  guardrailCatches,
  guardrailDraftsAvailable,
  guardrailLibrary,
  guardrailSuggestions,
  listGuardrails,
  listKnowledge,
  setGuardrailMode,
  SETTABLE_MODES,
  signedInSession,
  updateGuardrail,
  type ApprovedServers,
  type Guardrail,
  type GuardrailCatch,
  type GuardrailEdit,
  type GuardrailMode,
  type GuardrailSuggestion,
  type IntentDraft,
  type IntentDraftRule,
  type LibraryEntry,
  type RuleGuardrailDraft,
  type Session,
  type SettableMode,
  type SuggestionSource,
} from '../console-api.js';
import { capped, ConsoleUsageError, count, findById, oneLine, plural, shortId, spaceLabel } from '../console-format.js';
import { askYes, confirmed } from '../console-prompt.js';
import type { Endpoints } from '../endpoints.js';
import { namedMatcher } from '../guardrail-names.js';
import { decide, reportApplied } from '../knowledge/app-api.js';
import { ranAgainstRules, type RanAgainstRule } from '../knowledge/app-reads.js';
import { printable } from '../printable.js';
import type { SpacePromptIo } from '../space-choice.js';

export const GUARDRAILS_ACTIONS = [
  'list',
  'mode',
  'rm',
  'add',
  'edit',
  'library',
  'suggestions',
  'dismiss',
  'servers',
  'draft',
  'from-rule',
] as const;
export type GuardrailsAction = (typeof GUARDRAILS_ACTIONS)[number];

export const GUARDRAILS_USAGE = [
  'harbor guardrails                    list them, with how often each caught something',
  'harbor guardrails mode <id> observe  only count what it would catch',
  'harbor guardrails mode <id> hold     ask you before the agent goes on',
  'harbor guardrails mode <id> block    stop the agent',
  'harbor guardrails rm <id>            delete it',
  '',
  'harbor guardrails add "<command>" [observe|hold|block] [--because "<what the agent is told>"]',
  '                                     stop a command, for example "git push --force"; observe, or no mode, only counts',
  'harbor guardrails add from <id>      add one from the library or the suggestions; it blocks at once',
  'harbor guardrails add matcher \'<json>\' --because "<text>"   a file or MCP tool rule, as the Guardrails page stores it',
  'harbor guardrails edit <id> ["<command>" | matcher \'<json>\'] [--because "<text>"]',
  '                                     change what it catches or what the agent is told',
  'harbor guardrails library [<words>]  ready-made guardrails, and which are on',
  'harbor guardrails suggestions        commands your agents ran against a rule, and what your work suggests',
  'harbor guardrails dismiss <id> [--because "<why>"]   stop suggesting one',
  'harbor guardrails servers            the MCP servers your agents may call',
  'harbor guardrails servers allow <server> | remove <server> | block | observe',
  '',
  'harbor guardrails draft              read your rules for commands to stop, then list what it suggests',
  'harbor guardrails draft "<words>"    the guardrails one sentence asks for, shown before they are saved',
  'harbor guardrails from-rule <id>     the guardrail one of your rules asks for (ids: harbor rules)',
  '                                     Drafts are saved watching only; --yes saves without asking.',
].join('\n');

const SERVERS_USAGE = 'harbor guardrails servers [allow <server> | remove <server> | block | observe]';

/** What each mode does, in the words the list prints. */
const MODE_WORD: Record<GuardrailMode, string> = { BLOCK: 'blocks', HOLD: 'holds', WARN: 'warns', OBSERVE: 'observes' };

/** When a change reaches the agents. */
const PICKUP = "Agents' hooks pick it up on their next check-in.";

export interface GuardrailsOptions {
  readonly endpoints: Endpoints;
  readonly action: GuardrailsAction;
  readonly args: readonly string[];
  readonly interactive: boolean;
  readonly yes: boolean;
  readonly io?: SpacePromptIo;
  /** `--because`: what the agent is told when stopped, or why a suggestion is dismissed. */
  readonly because?: string;
  /** Where a draft is shown before the question. */
  readonly show?: (text: string) => void;
}

export interface GuardrailLine {
  readonly id: string;
  readonly shortId: string;
  readonly title: string;
  readonly mode: GuardrailMode;
  readonly space: string;
  readonly catches: number;
}

/** One ready-made guardrail, and what it does here when it is on. */
export interface LibraryLine extends LibraryEntry {
  readonly on: GuardrailMode | null;
}

/** One command agents ran against a rule, as `add from` takes it. */
export interface RanLine {
  readonly id: string;
  readonly command: string;
  readonly rule: string;
  readonly times: number;
}

export interface GuardrailsResult {
  readonly action: GuardrailsAction;
  readonly rows: readonly GuardrailLine[];
  readonly done: string | null;
  /** `library`. */
  readonly library?: readonly LibraryLine[];
  /** `suggestions`. */
  readonly ran?: readonly RanLine[];
  readonly suggestions?: readonly GuardrailSuggestion[];
  readonly undrafted?: number;
  /** `draft`: how many rules this run read for a command, and how many are left. */
  readonly drafted?: { readonly read: number; readonly left: number };
  /** `draft "<words>"` and `from-rule`: the guardrails saved, each watching. */
  readonly saved?: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  /** `servers`. */
  readonly servers?: ApprovedServers;
  /** `add` and `edit`: the guardrail made or changed. */
  readonly guardrail?: { readonly id: string; readonly title: string; readonly mode: GuardrailMode };
  /** `add from` a command agents ran: the History entry, for `harbor history undo`. */
  readonly historyId?: string | null;
}

export async function runGuardrails(opts: GuardrailsOptions): Promise<GuardrailsResult> {
  const session = await signedInSession(opts.endpoints);
  const more = await runAddAndBrowse(session, opts);
  if (more !== null) return more;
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
    default:
      throw new ConsoleUsageError(GUARDRAILS_USAGE);
  }
}

export function renderGuardrails(result: GuardrailsResult, options: { readonly all?: boolean } = {}): string {
  if (result.done !== null) return printable(result.done);
  if (result.library !== undefined) return renderLibrary(result.library, options.all === true);
  if (result.suggestions !== undefined) return renderSuggestions(result);
  if (result.servers !== undefined) return renderServers(result.servers);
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

// ─── add, edit, library, suggestions, servers ────────────────────────

/** `ran:` and the finding's short id: how `suggestions` names a command agents ran. */
const ranId = (ran: RanAgainstRule): string => `ran:${shortId(ran.finding.id)}`;

/** The mode word after the command (`hold`, `block`), or null when none was given. */
function modeWord(mode: string | undefined, usage: string): SettableMode | null {
  if (mode === undefined) return null;
  const wanted = mode.toUpperCase();
  if (!(SETTABLE_MODES as readonly string[]).includes(wanted)) throw new ConsoleUsageError(usage);
  return wanted as SettableMode;
}

/** `matcher '<json>'`, read as the JSON object the page would send. */
function matcherJson(json: string | undefined): Readonly<Record<string, unknown>> {
  if (json === undefined) throw new ConsoleUsageError(`Give the matcher as JSON: harbor guardrails add matcher '{"id":"no-env-writes","pathGlob":[".env*"]}' --because "<text>"`);
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new ConsoleUsageError(
      `The matcher is not JSON. Write it as the Guardrails page stores it, for example: matcher '{"id":"no-env-writes","pathGlob":[".env*"]}'`
    );
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConsoleUsageError('The matcher is one JSON object, with an "id" that names the rule.');
  }
  if (typeof (value as { id?: unknown }).id !== 'string') {
    throw new ConsoleUsageError('The matcher needs an "id": the key the rule is filed and counted under, such as "no-env-writes".');
  }
  return value as Readonly<Record<string, unknown>>;
}

/** The text a stopped agent reads, from `--because`, or a plain sentence naming the command. */
function titleFor(because: string | undefined, command: string | null): string {
  const said = because?.trim() ?? '';
  if (said !== '') return said;
  if (command === null) throw new ConsoleUsageError('Say what the agent is told when it is stopped: --because "<text>"');
  return `Do not run ${command}.`;
}

const ADD_USAGE =
  'harbor guardrails add "<command>" [observe|hold|block] [--because "<text>"]  |  add from <id>  |  add matcher \'<json>\' --because "<text>"';

/** The actions this file adds beside list, mode and rm; null for those three. */
async function runAddAndBrowse(session: Session, opts: GuardrailsOptions): Promise<GuardrailsResult | null> {
  const base = { action: opts.action, rows: [], done: null };
  switch (opts.action) {
    case 'add':
      if (opts.args[0] === 'from') {
        if (opts.args[1] === undefined || opts.args.length > 2) throw new ConsoleUsageError(ADD_USAGE);
        return addFrom(session, opts.args[1], base);
      }
      return addByHand(session, opts, base);
    case 'edit':
      return edit(session, opts, base);
    case 'library':
      return { ...base, library: await libraryLines(session, opts.args.join(' ')) };
    case 'suggestions': {
      const [list, ran] = await Promise.all([guardrailSuggestions(session), ranAgainstRules(session)]);
      return {
        ...base,
        ran: ran.map((r) => ({ id: ranId(r), command: r.command, rule: r.rule, times: r.times })),
        suggestions: list.suggestions,
        undrafted: list.undrafted,
      };
    }
    case 'dismiss':
      return dismiss(session, opts, base);
    case 'servers':
      return servers(session, opts, base);
    case 'draft':
      return opts.args.length === 0 ? draftFromRules(session, opts, base) : draftFromWords(session, opts, base);
    case 'from-rule':
      return draftFromRule(session, opts, base);
    default:
      return null;
  }
}

async function addByHand(
  session: Session,
  opts: GuardrailsOptions,
  base: GuardrailsResult
): Promise<GuardrailsResult> {
  const byMatcher = opts.args[0] === 'matcher';
  // One quoted command, then an optional mode word. More words means the
  // command was not quoted: `--force` would have been read as a flag.
  const [first, second, ...extra] = byMatcher ? opts.args.slice(1) : opts.args;
  if (extra.length > 0 || (byMatcher && second !== undefined)) {
    throw new ConsoleUsageError(`Put the command in quotes, then the mode: ${ADD_USAGE}`);
  }
  const command = byMatcher ? '' : (first ?? '').trim();
  if (!byMatcher && command === '') throw new ConsoleUsageError(ADD_USAGE);
  const mode = byMatcher ? null : modeWord(second, ADD_USAGE);
  const caught: GuardrailCatch = byMatcher ? { matcher: matcherJson(first) } : { command };
  const made = await createGuardrail(session, { ...caught, title: titleFor(opts.because, command === '' ? null : command) });
  // Every new rule watches first, as on the page; a mode word moves it up the
  // same way `harbor guardrails mode` does.
  if (mode !== null && mode !== 'OBSERVE') await setGuardrailMode(session, made.id, mode);
  const now = mode ?? 'OBSERVE';
  const what = command === '' ? `"${made.title}"` : command;
  return {
    ...base,
    guardrail: { id: made.id, title: made.title, mode: now },
    done:
      now === 'OBSERVE'
        ? `Watching ${what}: it counts what it would catch and stops nothing. To stop it: harbor guardrails mode ${shortId(made.id)} block`
        : `${what} now ${MODE_WORD[now]}. ${PICKUP} Undo: harbor guardrails rm ${shortId(made.id)}`,
  };
}

/**
 * `add from`: a command agents ran against a rule (`ran:<id>`), a suggestion's
 * key or a library id. The first is the finding's own Block choice, the
 * decision Needs you and the page's library make, so it lands in History;
 * the other two are the page's Add.
 */
async function addFrom(session: Session, wanted: string, base: GuardrailsResult): Promise<GuardrailsResult> {
  const id = wanted.trim();
  if (id.toLowerCase().startsWith('ran:')) {
    const tail = id.slice('ran:'.length).toLowerCase();
    const ran = (await ranAgainstRules(session)).filter(
      (r) => tail.length >= 4 && r.finding.id.toLowerCase().endsWith(tail)
    );
    if (ran.length !== 1) {
      throw new ConsoleUsageError(`No command agents ran with id "${id}". List them with: harbor guardrails suggestions`);
    }
    return blockRan(session, ran[0]!, base);
  }
  const accepted = await acceptGuardrails(session, [id]);
  const made = accepted.created[0];
  if (!made) {
    throw new ConsoleUsageError(
      `Nothing to add under "${id}": it is on already, was dismissed, or is not a library id or suggestion. See them with: harbor guardrails library, harbor guardrails suggestions`
    );
  }
  return {
    ...base,
    guardrail: { id: made.id, title: made.title, mode: 'BLOCK' },
    done: `Blocking: "${made.title}". ${PICKUP} Undo: harbor guardrails rm ${shortId(made.id)}`,
  };
}

async function blockRan(session: Session, ran: RanAgainstRule, base: GuardrailsResult): Promise<GuardrailsResult> {
  const decision = await decide(session, ran.finding.id, { optionId: ran.option.id });
  if (decision.changes.length > 0) {
    // A Block writes no file. If the server ever asks for one, say no, so it takes its side back.
    await reportApplied(session, ran.finding.id, { ok: false, error: 'harbor guardrails add writes no files' });
    throw new ConsoleUsageError(
      `Blocking ${ran.command} also changes files, so make it with: harbor needs fix ${shortId(ran.finding.id)} ${ran.option.id}`
    );
  }
  const applied = await reportApplied(session, ran.finding.id, { ok: true });
  return {
    ...base,
    historyId: applied.historyId,
    done:
      `Blocking ${ran.command}. ${PICKUP}` +
      (applied.historyId === null ? '' : ` Undo: harbor history undo ${shortId(applied.historyId)}`),
  };
}

async function edit(session: Session, opts: GuardrailsOptions, base: GuardrailsResult): Promise<GuardrailsResult> {
  const usage = 'harbor guardrails edit <id> ["<command>" | matcher \'<json>\'] [--because "<text>"]';
  const [id, ...words] = opts.args;
  if (!id) throw new ConsoleUsageError(usage);
  const rule = findById(await listGuardrails(session), id, 'guardrail', 'harbor guardrails');
  if (rule.matcher.mcpApproved !== undefined) {
    throw new ConsoleUsageError(`That is the approved MCP servers list. Change it with: ${SERVERS_USAGE}`);
  }
  const byMatcher = words[0] === 'matcher';
  if (words.length > (byMatcher ? 2 : 1)) throw new ConsoleUsageError(`Put the command in quotes: ${usage}`);
  const command = byMatcher ? '' : (words[0] ?? '').trim();
  const change: GuardrailEdit = {
    ...(command !== '' ? { command } : {}),
    ...(byMatcher ? { matcher: matcherJson(words[1]) } : {}),
    ...(opts.because !== undefined && opts.because.trim() !== '' ? { title: opts.because.trim() } : {}),
  };
  if (Object.keys(change).length === 0) throw new ConsoleUsageError(usage);
  const saved = await updateGuardrail(session, rule.id, change);
  const caught = change.command !== undefined || change.matcher !== undefined;
  return {
    ...base,
    guardrail: { id: saved.id, title: saved.title, mode: saved.mode },
    done:
      `Saved "${saved.title}".` +
      (caught ? ` What it catches changed, so its count starts again from now. ${PICKUP}` : ''),
  };
}

/** The library's shelves in the page's order (`LIBRARY_SHELVES` on the server). */
const SHELVES: readonly string[] = ['git', 'github', 'databases', 'docker', 'cloud', 'files', 'mcp'];

async function libraryLines(session: Session, words: string): Promise<LibraryLine[]> {
  const [entries, rules] = await Promise.all([guardrailLibrary(session), listGuardrails(session)]);
  const modeByKey = new Map<string, GuardrailMode>(rules.map((g: Guardrail) => [g.matcher.id, g.mode]));
  const terms = words.toLowerCase().split(/\s+/).filter(Boolean);
  const shelf = (entry: LibraryEntry): number => {
    const at = SHELVES.indexOf(entry.shelf);
    return at === -1 ? SHELVES.length : at;
  };
  return entries
    .map((entry, at) => ({ entry, at }))
    .sort((a, b) => shelf(a.entry) - shelf(b.entry) || a.at - b.at)
    .map(({ entry }) => entry)
    .filter((entry) => {
      const text = `${entry.id} ${entry.command} ${entry.why} ${entry.shelf} ${entry.tools.join(' ')}`.toLowerCase();
      return terms.every((term) => text.includes(term));
    })
    .map((entry) => ({ ...entry, on: modeByKey.get(entry.id) ?? null }));
}

async function dismiss(session: Session, opts: GuardrailsOptions, base: GuardrailsResult): Promise<GuardrailsResult> {
  const usage = 'harbor guardrails dismiss <id> [--because "<why>"]';
  const key = opts.args[0];
  if (!key) throw new ConsoleUsageError(usage);
  const { suggestions } = await guardrailSuggestions(session);
  const suggestion = suggestions.find((s) => s.key === key);
  if (!suggestion) {
    throw new ConsoleUsageError(`No suggestion with id "${key}". List them with: harbor guardrails suggestions`);
  }
  const why = opts.because?.trim() ?? '';
  const { proposalId } = await dismissGuardrailSuggestion(session, key, why === '' ? null : why);
  return {
    ...base,
    done:
      `${suggestion.command} is not suggested again.` +
      (proposalId === null ? '' : ' Your reason is in Review as a proposed rule: harbor review'),
  };
}

// ─── drafts: the page's three AI doors ───────────────────────────────

/** The most passes `draft` makes; each reads a batch of rules, as the page's loop does. */
const MAX_DRAFT_PASSES = 50;

const NO_DRAFT_KEY = 'Drafting needs an AI key, and this Harbor has none. Add one with: harbor local keys';

/** Before a draft: the page hides its drafting boxes when the app has no key for the draft model. */
async function canDraft(session: Session): Promise<void> {
  if ((await guardrailDraftsAvailable(session)) === false) throw new ConsoleUsageError(NO_DRAFT_KEY);
}

/** An app older than the route says so in words. */
function draftRefused(err: unknown): never {
  if (err instanceof ApiError && err.status === 404) {
    throw new ConsoleUsageError('The Harbor app on this machine is older than this command. Run harbor update, then try again.');
  }
  throw err;
}

/**
 * `draft`: "Draft from your rules", a batch per pass while a pass reads something, then the
 * suggestions. Each pass is a paid call to the person's AI key, so it asks first when there
 * are rules to read; `--yes` goes ahead, and with no terminal and no `--yes` nothing is read.
 */
async function draftFromRules(session: Session, opts: GuardrailsOptions, base: GuardrailsResult): Promise<GuardrailsResult> {
  await canDraft(session);
  const { undrafted } = await guardrailSuggestions(session);
  if (undrafted > 0 && !opts.yes) {
    const rules = plural(undrafted, 'rule');
    if (!opts.interactive) {
      throw new ConsoleUsageError(
        `Nothing was read: ${rules} to read, each pass a call to your AI key, and there is no terminal to ask in. To go ahead: harbor guardrails draft --yes`
      );
    }
    const go = await askYes(`Read ${rules} for a command to stop? Each pass is one call to your AI key, up to ${MAX_DRAFT_PASSES} passes.`, opts.io);
    if (!go) return { ...base, action: 'draft', done: 'Nothing was read.' };
  }
  let read = 0;
  let left = 0;
  try {
    for (let pass = 0; pass < MAX_DRAFT_PASSES; pass += 1) {
      const result = await draftGuardrailSuggestions(session);
      read += result.drafted;
      left = result.remaining;
      // A pass that read nothing (every call failed) would loop forever.
      if (result.drafted === 0 || result.remaining === 0) break;
    }
  } catch (err) {
    draftRefused(err);
  }
  const [list, ran] = await Promise.all([guardrailSuggestions(session), ranAgainstRules(session)]);
  return {
    ...base,
    action: 'draft',
    drafted: { read, left },
    ran: ran.map((r) => ({ id: ranId(r), command: r.command, rule: r.rule, times: r.times })),
    suggestions: list.suggestions,
    undrafted: list.undrafted,
  };
}

/** What one drafted guardrail catches, in a line: the command, the files or the MCP tool. */
export function caughtWords(matcher: Readonly<Record<string, unknown>>): string {
  const list = (value: unknown): string =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string').join(' ') : '';
  if (typeof matcher.mcpTool === 'string') {
    const server = typeof matcher.mcpServer === 'string' && matcher.mcpServer !== '' ? ` on ${matcher.mcpServer}` : '';
    return `the MCP tool ${matcher.mcpTool}${server}`;
  }
  if (Array.isArray(matcher.pathGlob)) {
    const tool = typeof matcher.tool === 'string' ? matcher.tool.toLowerCase() : '';
    const verb = tool === 'read' ? 'reading' : tool === 'edit' ? 'editing' : 'writing';
    return `${verb} ${list(matcher.pathGlob)}`;
  }
  const command = [typeof matcher.program === 'string' ? matcher.program : '', list(matcher.argv), list(matcher.flags)]
    .filter((part) => part !== '')
    .join(' ');
  return command === '' ? 'a command' : command;
}

/** Ask before a draft is saved; with no terminal and no `--yes`, say the line to run. */
async function saveAsked(opts: GuardrailsOptions, question: string, rerun: string): Promise<boolean> {
  if (opts.yes) return true;
  if (!opts.interactive) {
    throw new ConsoleUsageError(`Nothing was saved: there is no terminal to ask in. To save the draft: ${rerun} --yes`);
  }
  return askYes(question, opts.io);
}

function showDraft(opts: GuardrailsOptions, text: string): void {
  (opts.show ?? ((line: string) => process.stderr.write(`${line}\n`)))(text);
}

const FAILED_DRAFT = 'The draft did not come back this time. Nothing was saved; try again in a minute.';

/** `draft "<words>"`: "Describe it in words". Shows each rule, asks, saves each watching. */
async function draftFromWords(session: Session, opts: GuardrailsOptions, base: GuardrailsResult): Promise<GuardrailsResult> {
  const intent = opts.args.join(' ').trim();
  if (intent.length < 8) {
    throw new ConsoleUsageError('Say what agents must never do, in a sentence: harbor guardrails draft "never push to main"');
  }
  await canDraft(session);
  let draft: IntentDraft;
  try {
    draft = await draftGuardrailIntent(session, intent);
  } catch (err) {
    draftRefused(err);
  }
  if (draft.outcome === 'failed') throw new ConsoleUsageError(FAILED_DRAFT);
  if (draft.rules.length === 0) {
    const left = draft.leftToTheRule === null ? '' : ` ${draft.leftToTheRule}`;
    return {
      ...base,
      action: 'draft',
      done: `No guardrail can catch that as a pattern.${left} Keep it as a rule instead: harbor rules add "${intent}"`,
    };
  }
  showDraft(opts, draftLines(draft.rules, draft.wouldPass));
  const go = await saveAsked(
    opts,
    `Save ${plural(draft.rules.length, 'guardrail')}? Each one only watches until you turn it on.`,
    `harbor guardrails draft "${intent}"`
  );
  if (!go) return { ...base, action: 'draft', done: 'Nothing was saved.' };
  const saved: SavedGuardrail[] = [];
  const failed: string[] = [];
  // One refusal does not stop the others, as on the page.
  for (const rule of draft.rules) {
    try {
      const made = await createGuardrailFromDraft(session, { matcher: namedMatcher(rule.matcher), title: rule.title });
      saved.push({ id: made.id, title: made.title });
    } catch (err) {
      failed.push(`"${rule.title}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { ...base, action: 'draft', saved, done: savedLine(saved, failed) };
}

function draftLines(rules: readonly IntentDraftRule[], wouldPass: readonly string[]): string {
  const lines: string[] = [];
  for (const [at, rule] of rules.entries()) {
    lines.push(`${at + 1}. ${printable(rule.title)}`, `   catches ${printable(caughtWords(rule.matcher))}`);
    if (rule.wouldStop.length > 0) {
      lines.push(`   would stop: ${rule.wouldStop.slice(0, 3).map((c) => printable(c)).join(', ')}`);
    }
  }
  if (wouldPass.length > 0) lines.push('', `Still allowed: ${wouldPass.slice(0, 3).map((c) => printable(c)).join(', ')}`);
  return lines.join('\n');
}

interface SavedGuardrail {
  readonly id: string;
  readonly title: string;
}

function savedLine(saved: readonly SavedGuardrail[], failed: readonly string[]): string {
  const parts: string[] = [];
  const first = saved[0];
  if (first !== undefined) {
    parts.push(
      `Saved ${plural(saved.length, 'guardrail')}, watching only: ${saved.map((g) => `${shortId(g.id)} "${g.title}"`).join(', ')}.`,
      `To stop what it catches: harbor guardrails mode ${shortId(first.id)} block`
    );
  }
  for (const why of failed) parts.push(`Not saved: ${why}`);
  return parts.join(' ');
}

/** `from-rule <id>`: "Make this a guardrail" on one of Harbor's rules. */
async function draftFromRule(session: Session, opts: GuardrailsOptions, base: GuardrailsResult): Promise<GuardrailsResult> {
  const wanted = opts.args[0];
  if (wanted === undefined || opts.args.length > 1) {
    throw new ConsoleUsageError('harbor guardrails from-rule <id>   (the rule ids: harbor rules)');
  }
  const rules = (await listKnowledge(session, 'ACTIVE')).filter((r) => r.kind === 'rule');
  const rule = findById(rules, wanted, 'live rule', 'harbor rules');
  await canDraft(session);
  let draft: RuleGuardrailDraft;
  try {
    draft = await draftGuardrailFromRule(session, rule.id);
  } catch (err) {
    draftRefused(err);
  }
  if (draft.outcome === 'failed') throw new ConsoleUsageError(FAILED_DRAFT);
  if (draft.outcome === 'unbindable' || draft.matcher === null) {
    return { ...base, action: 'from-rule', done: `No guardrail for this rule: ${draft.reason ?? 'it names no command to stop.'}` };
  }
  showDraft(
    opts,
    [`Rule: ${oneLine(rule.text, 80)}`, `Guardrail: ${printable(draft.title)}`, `   catches ${printable(caughtWords(draft.matcher))}`].join('\n')
  );
  const go = await saveAsked(
    opts,
    'Save this guardrail? It only watches until you turn it on.',
    `harbor guardrails from-rule ${shortId(rule.id)}`
  );
  if (!go) return { ...base, action: 'from-rule', done: 'Nothing was saved.' };
  const made = await createGuardrailFromDraft(session, {
    matcher: namedMatcher(draft.matcher),
    title: draft.title,
    conventionId: rule.id,
  });
  const saved = [{ id: made.id, title: made.title }];
  return { ...base, action: 'from-rule', saved, done: savedLine(saved, []) };
}

/** The approved servers list; an app from before its route says to update. */
async function serversList(session: Session): Promise<ApprovedServers> {
  try {
    return await approvedServers(session);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      throw new ConsoleUsageError('The Harbor app on this machine is older than this command. Run harbor update, then try again.');
    }
    throw err;
  }
}

async function servers(session: Session, opts: GuardrailsOptions, base: GuardrailsResult): Promise<GuardrailsResult> {
  const [verb, ...rest] = opts.args;
  const name = rest.join(' ').trim();
  switch (verb) {
    case undefined:
      return { ...base, servers: await serversList(session) };
    case 'allow':
    case 'remove': {
      if (name === '') throw new ConsoleUsageError(SERVERS_USAGE);
      const list = await editApprovedServers(session, verb === 'allow' ? { add: name } : { remove: name });
      const first = verb === 'allow' && list.servers.length === 1;
      return {
        ...base,
        servers: list,
        done:
          verb === 'allow'
            ? `Allowed ${name}.` +
              (first ? ' The list only counts other servers until you turn blocking on: harbor guardrails servers block' : ` ${PICKUP}`)
            : `Removed ${name}. ${PICKUP}`,
      };
    }
    case 'block':
    case 'observe': {
      const list = await serversList(session);
      if (list.guardrail === null) {
        throw new ConsoleUsageError('There is no approved servers list yet. Allow a server first: harbor guardrails servers allow <server>');
      }
      const mode: SettableMode = verb === 'block' ? 'BLOCK' : 'OBSERVE';
      await setGuardrailMode(session, list.guardrail.id, mode);
      return {
        ...base,
        done:
          verb === 'block'
            ? `Agents are now refused every MCP server not on your list. ${PICKUP}`
            : `Servers not on your list are only counted now, not refused. ${PICKUP}`,
      };
    }
    default:
      throw new ConsoleUsageError(SERVERS_USAGE);
  }
}

// ─── rendering ───────────────────────────────────────────────────────

/** Where a repo URL points, as people name the repo: `acme/api`. */
function repoName(originUrl: string): string {
  try {
    const path = new URL(originUrl).pathname.replace(/^\/+|\/+$/g, '');
    return path === '' ? originUrl : path;
  } catch {
    return originUrl;
  }
}

/** Why a suggestion is offered, in one line: the workspace's own work first. */
function whyLine(sources: readonly SuggestionSource[]): string {
  const source = sources.find((s) => s.kind !== 'catalog') ?? sources[0];
  if (!source) return '';
  switch (source.kind) {
    case 'rule':
      return `your rule: ${source.statedBy ?? source.body}`;
    case 'deny':
      return `${repoName(source.originUrl)}'s Claude settings deny it`;
    case 'script':
      return `the ${source.name} script in ${repoName(source.originUrl)} runs it`;
    case 'catalog':
      return source.tools.length === 0 ? 'ready-made for any git repo' : `ready-made for ${source.tools.join(', ')}`;
  }
}

function renderLibrary(rows: readonly LibraryLine[], all: boolean): string {
  if (rows.length === 0) return 'Nothing in the library matches. See all of it: harbor guardrails library';
  const { shown, more } = capped(rows, all, 'Narrow it with words, for example: harbor guardrails library docker');
  const idWidth = Math.min(28, Math.max(...shown.map((r) => r.id.length)));
  const lines: string[] = [];
  let shelf: string | null = null;
  for (const row of shown) {
    if (row.shelf !== shelf) {
      shelf = row.shelf;
      lines.push('', `${shelf}:`);
    }
    const state = row.on === null ? '' : `  (on, ${MODE_WORD[row.on]})`;
    lines.push(`  ${row.id.padEnd(idWidth)}  ${oneLine(row.command, 40)}${state}`, `  ${''.padEnd(idWidth)}  ${oneLine(row.why, 80)}`);
  }
  return [
    `${plural(rows.length, 'ready-made guardrail')}, ${count(rows.filter((r) => r.on !== null).length)} on.`,
    ...lines,
    ...(more === null ? [] : ['', more]),
    '',
    'Add one (it blocks at once):  harbor guardrails add from <id>',
  ].join('\n');
}

function renderSuggestions(result: GuardrailsResult): string {
  const ran = result.ran ?? [];
  const suggestions = result.suggestions ?? [];
  const lines: string[] = [];
  if (result.drafted !== undefined) {
    const { read, left } = result.drafted;
    lines.push(
      read === 0 && left === 0
        ? 'Every rule was already read for a command.'
        : `Read ${plural(read, 'rule')} for a command to stop${left > 0 ? `; ${count(left)} still to read: run it again` : ''}.`,
      ''
    );
  }
  if (ran.length > 0) {
    lines.push('Commands your agents ran though a rule says not to:');
    const width = Math.max(...ran.map((r) => r.id.length));
    for (const r of ran) {
      const times = r.times === 1 ? 'ran once' : `ran ${count(r.times)} times`;
      lines.push(`  ${r.id.padEnd(width)}  ${oneLine(r.command, 36)}  ${times}`, `  ${''.padEnd(width)}  rule: ${oneLine(r.rule, 72)}`);
    }
  }
  if (suggestions.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push('Suggested from your work:');
    const width = Math.min(32, Math.max(...suggestions.map((s) => s.key.length)));
    for (const s of suggestions) {
      lines.push(`  ${oneLine(s.key, 32).padEnd(width)}  ${oneLine(s.command, 40)}`, `  ${''.padEnd(width)}  ${oneLine(whyLine(s.sources), 80)}`);
    }
  }
  if (lines.length === 0) lines.push('Nothing to suggest right now. Browse what is ready-made: harbor guardrails library');
  const undrafted = result.undrafted ?? 0;
  if (undrafted > 0) {
    lines.push('', `${plural(undrafted, 'rule')} not read for a command yet. Read them: harbor guardrails draft`);
  }
  if (ran.length + suggestions.length > 0) {
    lines.push('', 'Add one (it blocks at once):  harbor guardrails add from <id>   Not for you:  harbor guardrails dismiss <id>');
  }
  return lines.join('\n');
}

function renderServers(list: ApprovedServers): string {
  if (list.guardrail === null) {
    return [
      'No approved MCP servers list yet: agents may call any server.',
      'Start one with a server you trust:  harbor guardrails servers allow mcp.linear.app',
      '(name each server as harbor scan prints it: a host, or a program and package)',
    ].join('\n');
  }
  const blocking = list.guardrail.mode !== 'OBSERVE';
  const lines = [
    blocking
      ? 'Agents are refused every MCP server not on this list.'
      : 'Servers not on this list are counted, not refused. To refuse them: harbor guardrails servers block',
    '',
    `Allowed (${count(list.servers.length)}):`,
    '  Harbor',
    ...list.servers.map((name) => `  ${printable(name)}`),
  ];
  if (list.offList.length > 0) {
    lines.push('', blocking ? 'Blocked:' : 'Not on your list, still allowed:');
    for (const server of list.offList) {
      const calls = plural(server.stopped + server.counted, 'call');
      lines.push(`  ${oneLine(server.name, 60)}  ${calls}${server.approvable ? '' : '  (cannot be allowed by this name)'}`);
    }
  }
  lines.push('', SERVERS_USAGE);
  return lines.join('\n');
}
