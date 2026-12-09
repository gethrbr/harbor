// `harbor history`: the app's History page in the terminal. What Harbor
// changed, newest first, and taking one change back.
//
// Undo runs in the app's order, through the same code: this Mac's files go
// back first (the undo record the applier kept, shared by the app and the
// CLI), then the server takes back its own side and marks the entry undone.
// So a change made in the app is undone here, and the other way round.

import { homedir } from 'node:os';

import { signedInSession, type Session } from '../console-api.js';
import { age, capped, ConsoleUsageError, count, findById, oneLine, plural, shortId } from '../console-format.js';
import { terminalConfirm } from '../knowledge/apply/terminal-confirm.js';
import { putFilesBack, scannedFrom, wroteFiles, type ScannedMac } from '../knowledge/apply/write-through.js';
import { historyEntries, undoEntry, type HistoryEntry } from '../knowledge/app-api.js';
import { scanKnowledgeReport } from '../knowledge/scan.js';
import type { Endpoints } from '../endpoints.js';
import { printable, printableLines } from '../printable.js';
import type { SpacePromptIo } from '../space-choice.js';

export const HISTORY_ACTIONS = ['list', 'undo'] as const;
export type HistoryAction = (typeof HISTORY_ACTIONS)[number];

export const HISTORY_USAGE = [
  'harbor history                 what Harbor changed, newest first',
  'harbor history undo <id>       take one change back, files and all',
  'harbor history undo --last     take back the newest change not yet undone',
].join('\n');

/** What this command reads and writes, swapped by tests. */
export interface HistoryDeps {
  readonly session: (endpoints: Endpoints) => Promise<Session>;
  /** Reads this Mac (nothing is sent), only when an undo has no record and must write the entry's reverse changes. */
  readonly scan: () => Promise<ScannedMac>;
  readonly home: string;
  readonly show: (text: string) => void;
}

export function systemHistoryDeps(): HistoryDeps {
  return {
    session: signedInSession,
    scan: async () => scannedFrom((await scanKnowledgeReport({})).snapshot),
    home: homedir(),
    show: (text) => process.stderr.write(`${printableLines(text)}\n`),
  };
}

export interface HistoryOptions {
  readonly endpoints: Endpoints;
  readonly action: HistoryAction;
  readonly args: readonly string[];
  /** `--last`: the newest entry not yet undone. */
  readonly last: boolean;
  readonly interactive: boolean;
  readonly yes: boolean;
  readonly io?: SpacePromptIo;
  readonly deps?: HistoryDeps;
}

export type HistoryResult =
  | { readonly action: 'list'; readonly entries: readonly HistoryEntry[] }
  | {
      readonly action: 'undo';
      readonly entry: HistoryEntry;
      /** `undone`: files and Harbor's side both back. `files-only`: files back, Harbor did not record it. `failed`: nothing changed. */
      readonly outcome: 'undone' | 'files-only' | 'failed';
      readonly message: string;
    };

/** The entry `undo` names: by id (whole, or its last 4+ characters), or `--last`. */
function pickEntry(entries: readonly HistoryEntry[], opts: HistoryOptions): HistoryEntry {
  const usage = 'harbor history undo <id>   or   harbor history undo --last';
  if (opts.last) {
    if (opts.args[0] !== undefined) throw new ConsoleUsageError(usage);
    const newest = [...entries].sort((a, b) => b.at.localeCompare(a.at)).find((entry) => entry.undoneAt === null);
    if (newest === undefined) throw new ConsoleUsageError('Nothing to undo: every change in History is already undone.');
    return newest;
  }
  const wanted = opts.args[0];
  if (wanted === undefined || wanted.trim() === '') throw new ConsoleUsageError(usage);
  return findById(entries, wanted, 'change', 'harbor history');
}

async function undo(opts: HistoryOptions, deps: HistoryDeps, session: Session, entries: readonly HistoryEntry[]): Promise<HistoryResult> {
  const entry = pickEntry(entries, opts);
  const said = `"${oneLine(entry.summary, 80)}"`;
  if (entry.undoneAt !== null) {
    return { action: 'undo', entry, outcome: 'failed', message: `${said} was already undone ${age(entry.undoneAt)}.` };
  }
  const files = wroteFiles(entry);
  if (files) {
    const back = await putFilesBack(entry, terminalConfirm({ yes: opts.yes, interactive: opts.interactive, home: deps.home, show: deps.show, ...(opts.io ? { io: opts.io } : {}) }), deps.scan, deps.home);
    if (!back.ok) {
      const why = back.cancelled
        ? 'you said no.'
        : (back.error ?? 'the files could not be put back.');
      return {
        action: 'undo',
        entry,
        outcome: 'failed',
        message: `Nothing was undone: ${why} The change is still in place. If a file was edited since, put it back by hand.`,
      };
    }
  }
  try {
    await undoEntry(session, entry.id);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    if (!files) throw err;
    // The page's words for the same half-done undo: the files are back, History is not.
    return {
      action: 'undo',
      entry,
      outcome: 'files-only',
      message: `The files are back, but Harbor could not record the undo. ${why} Run harbor history undo ${shortId(entry.id)} again to finish; the files will not be touched again.`,
    };
  }
  return { action: 'undo', entry, outcome: 'undone', message: `Undone: ${said}.` };
}

export async function runHistory(opts: HistoryOptions): Promise<HistoryResult> {
  const deps = opts.deps ?? systemHistoryDeps();
  const session = await deps.session(opts.endpoints);
  const entries = await historyEntries(session);
  if (opts.action === 'list') return { action: 'list', entries };
  return undo(opts, deps, session, entries);
}

export function renderHistory(result: HistoryResult, options: { readonly all?: boolean } = {}): string {
  if (result.action === 'undo') return printable(result.message);
  if (result.entries.length === 0) return 'Nothing in History yet. What you choose in harbor needs, or in the app, shows up here.';
  const newest = [...result.entries].sort((a, b) => b.at.localeCompare(a.at));
  const { shown, more } = capped(newest, options.all === true, 'Newest first');
  const ageWidth = Math.max(...shown.map((entry) => age(entry.at).length));
  const lines = shown.map((entry) => {
    const state = entry.undoneAt === null ? '' : '  (undone)';
    return `  ${shortId(entry.id)}  ${age(entry.at).padEnd(ageWidth)}  ${oneLine(entry.summary, 72)}${state}`;
  });
  const open = result.entries.filter((entry) => entry.undoneAt === null).length;
  return [
    `${plural(result.entries.length, 'change')}; ${count(open)} can be undone.`,
    '',
    ...lines,
    ...(more === null ? [] : [more]),
    '',
    'Undo one:  harbor history undo <id>   The newest:  harbor history undo --last',
  ].join('\n');
}

export function historyExitCode(result: HistoryResult): number {
  return result.action === 'undo' && result.outcome !== 'undone' ? 1 : 0;
}
