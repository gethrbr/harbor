// A To fix choice that writes files is reported by the app that writes them,
// not by the page that asked. The page can be reloaded or sent elsewhere
// between the write and its report; then the files changed with no Changes
// row and no Undo. So the app keeps a small journal: an entry before it
// writes, removed once Harbor has heard the outcome. An entry still there when
// the app starts again (it closed mid-way) is settled then: every file holds
// what was asked, so it is reported written and reaches Changes with its Undo;
// no file was touched, so it is reported not written and Harbor takes its own
// side back; a write that only partly landed is left for the person, as the
// rule-edit check does (`landed-writes.ts`).

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { ApplyResult, Change } from '../../cli/src/knowledge/apply/changes.js';
import type { LandedDeps } from './landed-writes.js';
import type { AppliedReport, FindingApplied } from './local-app.js';

/** One To fix write the app started and Harbor has not yet heard about. */
export interface JournalEntry {
  readonly findingId: string;
  readonly changes: readonly Change[];
  /** ISO time the write started. */
  readonly at: string;
}

/** Where the entries live between runs. */
export interface ApplyJournal {
  list(): Promise<JournalEntry[]>;
  add(entry: JournalEntry): Promise<void>;
  remove(findingId: string): Promise<void>;
}

/** An entry this old is dropped unread: Harbor has long stopped waiting for it. */
export const JOURNAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** What the page gets back: how the write went, and Harbor's answer when the app could report it. */
export type FindingApplyReply = ApplyResult & { applied: FindingApplied | null };

/** The `/applied` body for a write's result: a Cancel is a plain "not written". */
export function reportOfResult(result: ApplyResult): AppliedReport {
  return result.error === undefined ? { ok: result.ok } : { ok: result.ok, error: result.error };
}

function isEntry(value: unknown): value is JournalEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry['findingId'] === 'string' && typeof entry['at'] === 'string' && Array.isArray(entry['changes']);
}

/**
 * The journal as one JSON file, readable by its owner only. Writes go through a
 * temporary file and a rename, so a crash leaves the old list or the new one.
 * A file that cannot be read counts as empty: the journal only ever adds a
 * report, so losing it costs what the page path cost before.
 */
export function fileJournal(path: string): ApplyJournal {
  const read = async (): Promise<JournalEntry[]> => {
    try {
      const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
      return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
    } catch {
      return [];
    }
  };
  const save = async (entries: JournalEntry[]): Promise<void> => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(temp, `${JSON.stringify(entries)}\n`, { mode: 0o600 });
    await rename(temp, path);
  };
  // One change at a time, so two writes in a row never drop each other's entry.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };
  return {
    list: () => serial(read),
    add: (entry) =>
      serial(async () => {
        const entries = (await read()).filter((e) => e.findingId !== entry.findingId);
        await save([...entries, entry]);
      }),
    remove: (findingId) =>
      serial(async () => {
        const entries = await read();
        const kept = entries.filter((e) => e.findingId !== findingId);
        if (kept.length !== entries.length) await save(kept);
      }),
  };
}

export interface FindingApplyDeps {
  readonly journal: ApplyJournal;
  /** Shows the diff and writes (`writeChanges` behind the bridge's checks). */
  readonly write: (changes: Change[]) => Promise<ApplyResult>;
  /** `POST /findings/:id/applied`; null when Harbor could not be told. */
  readonly report: (findingId: string, report: AppliedReport) => Promise<FindingApplied | null>;
  readonly now: () => number;
}

/**
 * Write one To fix choice's files and report the outcome, the journal entry
 * standing until Harbor has heard it. When the report cannot be sent, the
 * entry stays and `applied` is null, so the page can try the report itself.
 */
export async function applyFinding(deps: FindingApplyDeps, findingId: string, changes: Change[]): Promise<FindingApplyReply> {
  let journaled = true;
  try {
    await deps.journal.add({ findingId, changes, at: new Date(deps.now()).toISOString() });
  } catch {
    // No journal is no worse than before: the report below still goes out.
    journaled = false;
  }
  const result = await deps.write(changes);
  const applied = await deps.report(findingId, reportOfResult(result));
  if (applied !== null && journaled) await deps.journal.remove(findingId).catch(() => undefined);
  return { ...result, applied };
}

export interface JournalSettleDeps {
  readonly journal: ApplyJournal;
  readonly report: (findingId: string, report: AppliedReport) => Promise<FindingApplied | null>;
  readonly readText: LandedDeps['readText'];
  readonly now: () => number;
}

/**
 * What one change looks like on disk once written (as `landed-writes.ts`
 * judges a rule edit), `server` for one Harbor makes itself, and `unknown` for
 * a skill or plugin setting this check does not read: an entry holding one is
 * left for the person.
 */
async function landedHere(change: Change, readText: LandedDeps['readText']): Promise<boolean | 'server' | 'unknown'> {
  switch (change.type) {
    case 'file-edit':
      return (await readText(change.path)) === change.after;
    case 'file-create':
      return (await readText(change.path)) === change.text;
    case 'file-delete':
      return (await readText(change.path)) === null;
    case 'harbor-rule':
    case 'guardrail':
    case 'none':
      return 'server';
    default:
      return 'unknown';
  }
}

/** Why a write the last run never made is reported as not written. */
export const CLOSED_BEFORE_WRITING = 'The Harbor app closed before it wrote these files, so nothing was changed.';

/**
 * Settle what the last run left in the journal (see the top of this file).
 * Returns the finding ids reported. Never throws.
 */
export async function settleJournal(deps: JournalSettleDeps): Promise<string[]> {
  const settled: string[] = [];
  let entries: JournalEntry[];
  try {
    entries = await deps.journal.list();
  } catch {
    return settled;
  }
  for (const entry of entries) {
    try {
      const age = deps.now() - Date.parse(entry.at);
      if (!(age < JOURNAL_MAX_AGE_MS)) {
        await deps.journal.remove(entry.findingId);
        continue;
      }
      const marks = await Promise.all(entry.changes.map((change) => landedHere(change, deps.readText)));
      const local = marks.filter((mark) => mark !== 'server');
      let report: AppliedReport | null = null;
      if (local.every((mark) => mark === true)) report = { ok: true };
      else if (local.every((mark) => mark === false)) report = { ok: false, error: CLOSED_BEFORE_WRITING };
      if (report === null) continue;
      if ((await deps.report(entry.findingId, report)) === null) continue;
      await deps.journal.remove(entry.findingId);
      settled.push(entry.findingId);
    } catch {
      // One unreadable file leaves that entry for the next start; the others still count.
    }
  }
  return settled;
}
