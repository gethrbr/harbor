// The words `harbor memory` and `harbor instructions` take to narrow and order
// a list, the same lenses as the app's Memory and Instructions pages:
//
//   harbor memory list oldest                 Order: Oldest first
//   harbor memory list older 90d              Not changed in 90 days
//   harbor memory list corrections            Memory's kind tabs
//   harbor memory rm older 90d [corrections]  every one of those, after a y/N
//
// Words, not flags: the release adds no value flags (see `words.ts`).

import { ConsoleUsageError } from '../console-format.js';
import type { MemoryType } from '../knowledge/contract.js';

/** As the files list them, or by when the file last changed (the page's Order menu). */
export type ListOrder = 'file' | 'newest' | 'oldest';

/** One of Claude's four kinds, or `other` for a note without one (the page's tabs). */
export type NoteKind = MemoryType | 'other';

const KIND_WORDS: Record<string, NoteKind> = {
  corrections: 'feedback',
  correction: 'feedback',
  feedback: 'feedback',
  project: 'project',
  projects: 'project',
  references: 'reference',
  reference: 'reference',
  about: 'user',
  user: 'user',
  other: 'other',
};

export interface ListLens {
  readonly order: ListOrder;
  /** Only what has not changed in this many days; null for any age. */
  readonly olderDays: number | null;
  readonly kind: NoteKind | null;
  /** The words left: an agent, `harbor`. */
  readonly rest: readonly string[];
}

const DAY_MS = 86_400_000;

/** `90d`, `90`, `12w`: a number of days. */
function daysOf(word: string | undefined): number {
  const match = /^(\d+)\s*(d|days?|w|weeks?)?$/i.exec(word ?? '');
  if (!match) throw new ConsoleUsageError('Say how old in days: older 90d');
  const n = Number(match[1]);
  return /^w/i.test(match[2] ?? '') ? n * 7 : n;
}

/** Takes the order, age and kind words out of `words` (lower case); a kind only for `memory`. */
export function listLens(words: readonly string[], notes: boolean): ListLens {
  let order: ListOrder = 'file';
  let olderDays: number | null = null;
  let kind: NoteKind | null = null;
  const rest: string[] = [];
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at]!.toLowerCase();
    if (word === 'newest' || word === 'oldest') order = word;
    else if (word === 'older') {
      olderDays = daysOf(words[at + 1]);
      at += 1;
    } else if (notes && KIND_WORDS[word] !== undefined) kind = KIND_WORDS[word]!;
    else rest.push(word);
  }
  return { order, olderDays, kind, rest };
}

interface Dated {
  readonly writtenAt: string | null;
  readonly memoryType?: MemoryType;
}

/** Not changed in `days` days. Harbor's rules have no file, so no age, and never count. */
export function olderThan(item: Dated, days: number, now: Date): boolean {
  if (item.writtenAt === null) return false;
  const at = Date.parse(item.writtenAt);
  return Number.isFinite(at) && now.getTime() - at >= days * DAY_MS;
}

export function inNoteKind(item: Dated, kind: NoteKind | null): boolean {
  if (kind === null) return true;
  return kind === 'other' ? item.memoryType === undefined : item.memoryType === kind;
}

/** In the lens's order: newest or oldest change first, undated last, ties as written. */
export function inOrder<T extends Dated>(rows: readonly T[], order: ListOrder): T[] {
  if (order === 'file') return [...rows];
  const time = (row: T): number | null => {
    const at = row.writtenAt === null ? NaN : Date.parse(row.writtenAt);
    return Number.isFinite(at) ? at : null;
  };
  return rows
    .map((row, index) => ({ row, index, at: time(row) }))
    .sort((a, b) => {
      if (a.at === null || b.at === null) return a.at === b.at ? a.index - b.index : a.at === null ? 1 : -1;
      return (order === 'newest' ? b.at - a.at : a.at - b.at) || a.index - b.index;
    })
    .map(({ row }) => row);
}

/** "today", "3 days ago", "5 weeks ago", "4 months ago", "2 years ago": the app's words. */
export function agoWords(at: string, now: Date): string {
  const days = Math.max(0, Math.floor((now.getTime() - Date.parse(at)) / DAY_MS));
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.floor(days / 7)} weeks ago`;
  if (days < 365) return `${Math.floor(days / 30)} months ago`;
  const years = Math.floor(days / 365);
  return years === 1 ? 'a year ago' : `${years} years ago`;
}
