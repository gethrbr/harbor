// A write the last run of the app made but never reported (the app closed
// between writing the files and telling Harbor) is reported when the app
// starts again, so it reaches History with its Undo instead of waiting out the
// hour. Only a write whose every file already holds what it asked for is
// reported; anything else is left to the person (the rule is not held: the
// server lets a new change through after two minutes, and every write checks
// the file before it writes).

import { readFile, stat } from 'node:fs/promises';

import type { Change, WaitingEditsResponse } from '../../cli/src/knowledge/contract.js';

/** A write younger than this may be the CLI's, between its write and its report. */
export const LANDED_MIN_AGE_MS = 10_000;

export interface LandedDeps {
  /** `GET /knowledge/items/edits/waiting`, or null when it cannot be read. */
  readonly waiting: () => Promise<WaitingEditsResponse | null>;
  /** `POST /knowledge/items/edits/:editId/applied` with `{ ok: true }`. */
  readonly reportWritten: (editId: string) => Promise<boolean>;
  /** A file's text, or null when nothing is there. */
  readonly readText: (path: string) => Promise<string | null>;
  readonly now: () => number;
}

/** What one change looks like on disk once it is written, or `unknown` for one this check cannot judge. */
async function landed(change: Change, readText: LandedDeps['readText']): Promise<boolean | 'server' | 'unknown'> {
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
      // Made by the server itself, not written on this computer.
      return 'server';
    default:
      return 'unknown';
  }
}

/**
 * Report every waiting write that is already on disk in full. Returns the ids
 * reported. Never throws: a failure here only means the write waits as before.
 */
export async function reportLandedWrites(deps: LandedDeps): Promise<string[]> {
  const reported: string[] = [];
  let answer: WaitingEditsResponse | null;
  try {
    answer = await deps.waiting();
  } catch {
    return reported;
  }
  for (const edit of answer?.edits ?? []) {
    const age = deps.now() - Date.parse(edit.createdAt);
    if (!(age >= LANDED_MIN_AGE_MS)) continue;
    try {
      const marks = await Promise.all(edit.changes.map((change) => landed(change, deps.readText)));
      const local = marks.filter((mark) => mark !== 'server');
      if (local.length === 0 || !local.every((mark) => mark === true)) continue;
      if (await deps.reportWritten(edit.editId)) reported.push(edit.editId);
    } catch {
      // One unreadable file leaves that write waiting; the others still count.
    }
  }
  return reported;
}

/** A file's text as the checks above read it: null when there is no file. */
export async function readTextOrNull(path: string): Promise<string | null> {
  try {
    if (!(await stat(path)).isFile()) return null;
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}
