// `harbor needs`: the app's Needs you page in the terminal. List what waits
// for a decision, show one card, and make a choice.
//
// A choice runs the app's three steps, through the same code: the backend
// decides (and makes Harbor's own side), this Mac writes the files through the
// shared applier after showing the diff and asking, then the backend hears how
// the write went and records it in History. So a change made here is undone in
// the app's History, and the other way round (`harbor history undo`).

import { homedir } from 'node:os';

import { signedInSession, type Session } from '../console-api.js';
import { ConsoleUsageError, findById, IdNotFoundError, plural, shortId } from '../console-format.js';
import { isLocalChange } from '../knowledge/apply/apply.js';
import type { Change } from '../knowledge/apply/changes.js';
import { terminalConfirm } from '../knowledge/apply/terminal-confirm.js';
import { scannedFrom, writeChanges, type ScannedMac } from '../knowledge/apply/write-through.js';
import { decide, knowledgeItems, openFindings, reportApplied, setSkipped, skippedFindings } from '../knowledge/app-api.js';
import { summary } from '../knowledge/items-api.js';
import { resolveProject } from '../knowledge/project-filter.js';
import type { Finding, FindingOption } from '../knowledge/contract.js';
import { KIND_HINTS, kindLabel } from '../knowledge/finding-words.js';
import { scanKnowledgeReport } from '../knowledge/scan.js';
import type { Endpoints } from '../endpoints.js';
import { printable, printableLines } from '../printable.js';
import type { SpacePromptIo } from '../space-choice.js';

export const NEEDS_ACTIONS = ['list', 'show', 'fix', 'skip', 'skipped', 'unskip'] as const;
export type NeedsAction = (typeof NEEDS_ACTIONS)[number];

export const NEEDS_USAGE = [
  'harbor needs                        what needs a decision, numbered',
  'harbor needs show <n>               one card: why, what Harbor found, your choices',
  'harbor needs fix <n> <choice>       make a choice: shows each file change and asks',
  '                                    (--yes writes without asking)',
  'harbor needs fix <n> <choice> 1,3   the choice for only rows 1 and 3 of the card ("Let me pick")',
  "harbor needs skip <n>               take a card off the list without deciding (the app's Skip)",
  'harbor needs skipped                the cards you skipped, numbered',
  'harbor needs unskip <n>             put a skipped card back (n from harbor needs skipped)',
].join('\n');

/** What this command reads and writes, swapped by tests. */
export interface NeedsDeps {
  readonly session: (endpoints: Endpoints) => Promise<Session>;
  /** Reads this Mac (nothing is sent) for the files Harbor may change. */
  readonly scan: () => Promise<ScannedMac>;
  readonly home: string;
  /** Where the diff goes before the question. */
  readonly show: (text: string) => void;
}

export function systemNeedsDeps(): NeedsDeps {
  return {
    session: signedInSession,
    scan: async () => scannedFrom((await scanKnowledgeReport({})).snapshot),
    home: homedir(),
    show: (text) => process.stderr.write(`${printableLines(text)}\n`),
  };
}

export interface NeedsOptions {
  readonly endpoints: Endpoints;
  readonly action: NeedsAction;
  readonly args: readonly string[];
  readonly interactive: boolean;
  readonly yes: boolean;
  readonly io?: SpacePromptIo;
  readonly deps?: NeedsDeps;
  /** `--project <name|folder>`: only that project's cards, numbered as listed (`resolveProject`). */
  readonly project?: string;
  /** Where a folder in `--project` is read from. */
  readonly cwd?: string;
}

export type NeedsResult =
  | { readonly action: 'list'; readonly findings: readonly Finding[]; readonly project?: string }
  | { readonly action: 'show'; readonly number: number; readonly finding: Finding; readonly home: string }
  | { readonly action: 'skipped'; readonly findings: readonly Finding[] }
  | { readonly action: 'skip' | 'unskip'; readonly finding: Finding }
  | {
      readonly action: 'fix';
      readonly finding: Finding;
      readonly option: FindingOption;
      /** `done`: decided and recorded. `open`: a file to fix by hand, nothing decided. `cancelled` / `failed`: nothing changed. */
      readonly outcome: 'done' | 'open' | 'cancelled' | 'failed';
      readonly historyId: string | null;
      /** Every file this Mac changed. */
      readonly wrote: readonly string[];
      readonly message: string;
      readonly home: string;
    };

/** The list a card is typed back from: the command that prints it and what it says when empty. */
export interface CardList {
  readonly command: string;
  readonly empty: string;
  readonly what: string;
}

export const OPEN_CARDS: CardList = { command: 'harbor needs', empty: 'Nothing needs you right now.', what: 'open card' };
export const SKIPPED_CARDS: CardList = { command: 'harbor needs skipped', empty: 'You skipped nothing.', what: 'skipped card' };

/**
 * A card typed back: its id (whole, or the last 4+ characters), or its number in the list.
 * An id is tried first: the id the app and `harbor needs` print is a card id's last six
 * characters, and some are all digits (`123456`), which must not be read as a number.
 */
export function pickFinding(
  findings: readonly Finding[],
  wanted: string | undefined,
  usage: string,
  list: CardList = OPEN_CARDS
): { finding: Finding; number: number } {
  if (wanted === undefined || wanted.trim() === '') throw new ConsoleUsageError(usage);
  const byId = cardById(findings, wanted);
  if (byId !== null) return { finding: byId, number: findings.indexOf(byId) + 1 };
  if (/^\d+$/.test(wanted)) {
    const at = Number.parseInt(wanted, 10);
    const finding = findings[at - 1];
    if (finding === undefined) {
      throw new ConsoleUsageError(
        findings.length === 0
          ? list.empty
          : `There is no card ${wanted}: ${list.command} lists ${plural(findings.length, 'card')}, 1 to ${findings.length}.`
      );
    }
    return { finding, number: at };
  }
  if (findings.length === 0) throw new ConsoleUsageError(list.empty);
  const finding = findById(findings, wanted, list.what, list.command);
  return { finding, number: findings.indexOf(finding) + 1 };
}

/** The one card whose id is `wanted` or ends with it (4+ characters), else null. */
function cardById(findings: readonly Finding[], wanted: string): Finding | null {
  try {
    return findById(findings, wanted, 'card', '');
  } catch (error) {
    if (error instanceof IdNotFoundError) return null;
    throw error;
  }
}

/** A choice typed back: its number in `harbor needs show`, or its id (`block`, `remove`, ...). */
export function pickOption(finding: Finding, wanted: string | undefined, usage: string): FindingOption {
  if (wanted === undefined || wanted.trim() === '') throw new ConsoleUsageError(usage);
  const byNumber = /^\d+$/.test(wanted) ? finding.options[Number.parseInt(wanted, 10) - 1] : undefined;
  const option = byNumber ?? finding.options.find((o) => o.id === wanted.trim());
  if (option !== undefined) return option;
  const choices = finding.options.map((o, i) => `${i + 1} (${o.id})`).join(', ');
  throw new ConsoleUsageError(`"${wanted}" is not one of this card's choices. Pick one of: ${choices}.`);
}

/** The changes an option makes, as the app's Needs you page has them: Harbor's own and this Mac's. */
const changesOf = (option: FindingOption): readonly Change[] => option.changes as readonly Change[];

const writesHere = (option: FindingOption): boolean => changesOf(option).some(isLocalChange);

/** A path as the app shows it: `~` for the home folder. */
function shortPath(path: string, home: string): string {
  return home !== '' && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function lineCount(text: string): number {
  return text.split('\n').filter((line) => line.trim() !== '').length;
}

/** `-1 line`, `+2 lines`, or `reworded` when the count did not move, as the app tags a file edit. */
function lineDelta(before: string, after: string): string {
  const delta = lineCount(after) - lineCount(before);
  if (delta === 0) return 'reworded';
  const n = Math.abs(delta);
  return `${delta < 0 ? '-' : '+'}${n} ${n === 1 ? 'line' : 'lines'}`;
}

/** What an option changes, one tag per place it touches, in the app's words. */
export function describeChanges(changes: readonly Change[], home: string): string[] {
  const tags: string[] = [];
  const harborRules = changes.filter((c) => c.type === 'harbor-rule').length;
  if (harborRules === 1) tags.push('A Harbor rule');
  if (harborRules > 1) tags.push(`${harborRules} Harbor rules`);
  for (const change of changes) {
    if (change.type === 'guardrail') tags.push(change.repoId ? `A block in ${change.repoId}` : 'A block everywhere');
    if (change.type === 'file-edit') tags.push(`${shortPath(change.path, home)} ${lineDelta(change.before, change.after)}`);
    if (change.type === 'file-delete') tags.push(`${shortPath(change.path, home)} deleted`);
    if (change.type === 'file-create') tags.push(`${shortPath(change.path, home)} new`);
    if (change.type === 'skill-setting') tags.push(`The skill ${change.skill}: ${change.value ?? 'default'}`);
    if (change.type === 'plugin-setting') {
      tags.push(`The plugin ${change.plugin} ${change.value === null ? 'back to default' : change.value ? 'on' : 'off'}`);
    }
    if (change.type === 'skill-create') tags.push(`${shortPath(change.path, home)} new skill`);
    if (change.type === 'skill-remove') tags.push(`${shortPath(change.path, home)} removed`);
    if (change.type === 'skill-move') tags.push(`${shortPath(change.path, home)} moved`);
  }
  if (tags.length === 0) tags.push('Nothing changes');
  return tags;
}

/**
 * The ids `harbor needs fix <n> <choice> 1,3` names: for the unused-skills card the skills' paths,
 * otherwise the rules the evidence rows are, matched by file and line as the
 * app matches them.
 */
async function pickedIds(session: Session, finding: Finding, option: FindingOption, pick: string, fixLine: string): Promise<string[]> {
  const numbers = pick.split(',').map((part) => part.trim());
  const rows = numbers.map((n) => (/^\d+$/.test(n) ? finding.evidence[Number.parseInt(n, 10) - 1] : undefined));
  if (rows.some((row) => row === undefined) || rows.length === 0) {
    throw new ConsoleUsageError(
      `Name the rows by their numbers in harbor needs show, 1 to ${finding.evidence.length}, such as: ${fixLine} 1,2`
    );
  }
  if (changesOf(option).some((change) => change.type === 'skill-setting')) {
    return rows.map((row) => row!.path ?? '').filter((path) => path !== '');
  }
  const items = await knowledgeItems(session);
  return rows.map((row) => {
    const item = items.find((each) => row!.path !== null && each.source.path === row!.path && each.source.line === row!.line);
    if (item === undefined) {
      throw new ConsoleUsageError(`Harbor no longer has the rule "${printable(row!.text)}". Scan again (harbor knowledge --send), then pick once more.`);
    }
    return item.id;
  });
}

async function fix(opts: NeedsOptions, deps: NeedsDeps, session: Session, findings: readonly Finding[]): Promise<NeedsResult> {
  const usage = 'harbor needs fix <n> <choice>   (the choices: harbor needs show <n>)';
  const { finding } = pickFinding(findings, opts.args[0], usage);
  const option = pickOption(finding, opts.args[1], usage);
  const fixLine = `harbor needs fix ${shortId(finding.id)} ${option.id}`;
  const done = (rest: Omit<Extract<NeedsResult, { action: 'fix' }>, 'action' | 'finding' | 'option' | 'home'>): NeedsResult => ({
    action: 'fix',
    finding,
    option,
    home: deps.home,
    ...rest,
  });

  if (option.open !== undefined) {
    return done({
      outcome: 'open',
      historyId: null,
      wrote: [],
      message: `Open ${shortPath(option.open, deps.home)} and change it by hand. This card stays in harbor needs.`,
    });
  }
  // Asked before anything is decided, so Harbor's side is never made with no one to say yes to the files.
  if (writesHere(option) && !opts.yes && !opts.interactive) {
    throw new ConsoleUsageError(`This changes files on this computer, and there is no terminal to ask in. To go ahead: ${fixLine} --yes`);
  }
  const pick = opts.args[2];
  const itemIds = pick === undefined ? undefined : await pickedIds(session, finding, option, pick, fixLine);
  if (option.id === 'pick' && itemIds === undefined) {
    throw new ConsoleUsageError(`Pick the rows to send by their numbers in harbor needs show, such as: ${fixLine} 1,2`);
  }
  // The files Harbor may change are the ones a scan of this Mac read, as in the app.
  const scanned = writesHere(option) ? await deps.scan() : { files: new Set<string>() };

  const decision = await decide(session, finding.id, itemIds === undefined ? { optionId: option.id } : { optionId: option.id, itemIds });
  const outcome = await writeChanges(decision.changes, terminalConfirm({ yes: opts.yes, interactive: opts.interactive, home: deps.home, show: deps.show, ...(opts.io ? { io: opts.io } : {}) }), scanned, deps.home);
  const applied = await reportApplied(session, finding.id, outcome.error === undefined ? { ok: outcome.ok } : { ok: outcome.ok, error: outcome.error });
  const wrote = outcome.ok ? decision.changes.filter(isLocalChange).map((change) => change.path) : [];

  if (outcome.ok) {
    const undo = applied.historyId === null ? '' : ` Undo it: harbor history undo ${shortId(applied.historyId)}`;
    return done({ outcome: 'done', historyId: applied.historyId, wrote, message: `Done: ${option.label}.${undo}` });
  }
  if (outcome.cancelled) {
    return done({ outcome: 'cancelled', historyId: null, wrote, message: 'Nothing was changed: you said no. The card is still in harbor needs.' });
  }
  const again = outcome.stale
    ? 'Read this computer again (harbor knowledge --send), then run the same command.'
    : 'Nothing else changed; try again, or pick another choice.';
  return done({
    outcome: 'failed',
    historyId: null,
    wrote,
    message: `The files were not changed. ${asSentence(outcome.error ?? '')} ${again}`.replace(/\s+/g, ' ').trim(),
  });
}

/** A reason as one sentence, whatever its own punctuation. */
function asSentence(reason: string): string {
  const text = reason.trim().replace(/[.!?\s]+$/, '');
  return text === '' ? '' : `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/** The project `--project` names, by name, id or folder, from the app's last scan. */
async function oneProject(session: Session, wanted: string, cwd: string): Promise<{ id: string; name: string }> {
  const [scan, items] = await Promise.all([summary(session), knowledgeItems(session)]);
  const id = resolveProject(scan.repos, wanted, { cwd, items });
  return { id, name: scan.repos.find((r) => r.id === id)?.name ?? id };
}

export async function runNeeds(opts: NeedsOptions): Promise<NeedsResult> {
  const deps = opts.deps ?? systemNeedsDeps();
  const session = await deps.session(opts.endpoints);
  if (opts.action === 'skipped' || opts.action === 'unskip') {
    const skipped = await skippedFindings(session);
    if (opts.action === 'skipped') return { action: 'skipped', findings: skipped };
    const { finding } = pickFinding(skipped, opts.args[0], 'harbor needs unskip <n>   (the numbers: harbor needs skipped)', SKIPPED_CARDS);
    await setSkipped(session, finding.id, false);
    return { action: 'unskip', finding };
  }
  const all = await openFindings(session);
  const only = opts.project === undefined ? null : await oneProject(session, opts.project, opts.cwd ?? process.cwd());
  // With --project, show and fix count in the same narrowed list the list printed.
  const findings = only === null ? all : all.filter((f) => f.repoId === only.id);
  switch (opts.action) {
    case 'list':
      return only === null ? { action: 'list', findings } : { action: 'list', findings, project: only.name };
    case 'show': {
      const { finding, number } = pickFinding(findings, opts.args[0], 'harbor needs show <n>');
      return { action: 'show', number, finding, home: deps.home };
    }
    case 'fix':
      return fix(opts, deps, session, findings);
    case 'skip': {
      const { finding } = pickFinding(findings, opts.args[0], 'harbor needs skip <n>');
      await setSkipped(session, finding.id, true);
      return { action: 'skip', finding };
    }
  }
}

/** The project and the kind, the grey line over a card. */
function meta(finding: Finding): string {
  return finding.repoId ? `${kindLabel(finding)} · ${printable(finding.repoId)}` : kindLabel(finding);
}

function renderShow(result: Extract<NeedsResult, { action: 'show' }>): string {
  const { finding, home } = result;
  const ref = shortId(finding.id);
  const hint = KIND_HINTS[finding.kind];
  const where = (path: string | null, line: number | null): string =>
    path === null ? '' : `${printable(shortPath(path, home))}${line === null ? '' : `:${line}`}  `;
  const evidence = finding.evidence.map((e, i) => {
    const agents = e.loadedBy && e.loadedBy.length > 0 ? `  (read by ${e.loadedBy.join(', ')})` : '';
    const note = e.note ? `\n       ${printable(e.note)}` : '';
    return `  ${String(i + 1).padStart(2)}  ${where(e.path, e.line)}${printable(e.text)}${agents}${note}`;
  });
  const options = finding.options.map((o, i) => {
    const tags = o.open !== undefined ? [`Opens ${shortPath(o.open, home)} to change by hand`] : describeChanges(changesOf(o), home);
    return [
      `  ${String(i + 1).padStart(2)}  ${printable(o.label)}${o.suggested ? '   (suggested)' : ''}   [${o.id}]`,
      ...(o.detail.trim() === '' ? [] : [`      ${printable(o.detail)}`]),
      `      Changes: ${printable(tags.join(', '))}`,
    ].join('\n');
  });
  return [
    `${result.number}. ${meta(finding)}   (${ref})`,
    printable(finding.question),
    ...(hint === undefined ? [] : [hint]),
    '',
    `Why: ${printable(finding.why)}`,
    ...(finding.evidence.length === 0 ? [] : ['', 'What Harbor found:', ...evidence]),
    ...(finding.proof === null ? [] : ['', `Proof: ${printable(finding.proof)}`]),
    '',
    'Your choices:',
    ...options,
    '',
    `Choose one:  harbor needs fix ${ref} <choice>`,
  ].join('\n');
}

export function renderNeeds(result: NeedsResult): string {
  switch (result.action) {
    case 'list': {
      const where = result.project === undefined ? '' : ` --project ${result.project}`;
      if (result.findings.length === 0) {
        return result.project === undefined
          ? 'Nothing needs you. Harbor checks again after each scan of this computer (harbor knowledge --send).'
          : `Nothing in ${printable(result.project)} needs you. Every project: harbor needs`;
      }
      const width = String(result.findings.length).length;
      const rows = result.findings.map(
        (f, i) => `  ${String(i + 1).padStart(width)}  ${shortId(f.id)}  ${meta(f)}\n  ${' '.repeat(width)}          ${printable(f.question)}`
      );
      return [
        `${plural(result.findings.length, 'thing needs', 'things need')} you${result.project === undefined ? '' : ` in ${printable(result.project)}`}.`,
        '',
        ...rows,
        '',
        `See one:  harbor needs show <n>${where}   Choose:  harbor needs fix <n> <choice>${where}`,
      ].join('\n');
    }
    case 'show':
      return renderShow(result);
    case 'skipped': {
      if (result.findings.length === 0) return 'You skipped nothing. harbor needs skip <n> takes a card off the list.';
      const width = String(result.findings.length).length;
      const rows = result.findings.map(
        (f, i) => `  ${String(i + 1).padStart(width)}  ${shortId(f.id)}  ${meta(f)}\n  ${' '.repeat(width)}          ${printable(f.question)}`
      );
      return [`${plural(result.findings.length, 'card')} skipped.`, '', ...rows, '', 'Put one back:  harbor needs unskip <n>'].join('\n');
    }
    case 'skip':
      return `Skipped: ${printable(result.finding.question)}\nPut it back: harbor needs unskip ${shortId(result.finding.id)}`;
    case 'unskip':
      return `Back in harbor needs: ${printable(result.finding.question)}`;
    case 'fix': {
      const files = result.wrote.map((path) => `  ${printable(shortPath(path, result.home))}`);
      return [printable(result.message), ...(files.length === 0 ? [] : ['Changed:', ...files])].join('\n');
    }
  }
}

export function needsExitCode(result: NeedsResult): number {
  return result.action === 'fix' && result.outcome === 'failed' ? 1 : 0;
}
