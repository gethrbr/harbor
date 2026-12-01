// What `harbor review`, `harbor rules` and `harbor spaces` share: how an id is
// shown and typed back, how a Space is named, how old a thing is.

import type { Space } from './api.js';
import { printable } from './printable.js';

/**
 * The id a person types. A cuid's head is its timestamp, so rows made the same
 * hour share it; its tail is random, so six characters of it tell rows apart.
 */
export const shortId = (id: string): string => id.slice(-6);

/** An id typed back, matched as the whole id or its tail. */
export class IdNotFoundError extends Error {
  constructor(wanted: string, what: string, listCommand: string) {
    super(`No ${what} with id "${wanted}". List them with: ${listCommand}`);
    this.name = 'IdNotFoundError';
  }
}

export function findById<T extends { readonly id: string }>(
  rows: readonly T[],
  wanted: string,
  what: string,
  listCommand: string
): T {
  const exact = rows.find((r) => r.id === wanted);
  if (exact) return exact;
  const tail = wanted.trim().toLowerCase();
  const matches = tail.length >= 4 ? rows.filter((r) => r.id.toLowerCase().endsWith(tail)) : [];
  if (matches.length === 1) return matches[0]!;
  throw new IdNotFoundError(wanted, what, listCommand);
}

/** The Space a row is in, by name, or "all Spaces" for a workspace-wide one. */
export function spaceLabel(spaceId: string | null, spaces: readonly Space[]): string {
  if (spaceId === null) return 'all Spaces';
  const space = spaces.find((p) => p.id === spaceId);
  return space ? printable(space.name) : 'a Space you are not in';
}

/** A Space named on the command line, by name (any case) or id. */
export function findSpaceByName(spaces: readonly Space[], wanted: string): Space | null {
  return (
    spaces.find((p) => p.id === wanted) ??
    spaces.find((p) => p.name.toLowerCase() === wanted.trim().toLowerCase()) ??
    null
  );
}

export function age(iso: string, now: number = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** One line of a row's text, cut to fit a list. */
export function oneLine(text: string, width = 72): string {
  const flat = printable(text).replace(/\s+/g, ' ').trim();
  return flat.length > width ? `${flat.slice(0, width - 1)}…` : flat;
}

/** A count as people read it: 1,204, not 1204. */
export const count = (n: number): string => n.toLocaleString('en-US');

export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${count(n)} ${n === 1 ? one : many}`;

/**
 * How many rows a list prints before it stops. The server sends every row;
 * past this a terminal list is a wall nobody reads, so the rest is counted,
 * not printed, and `--all` or `--json` still gives all of it.
 */
export const LIST_LIMIT = 30;

/** The rows a list prints, and the line that says what it left out. */
export function capped<T>(rows: readonly T[], all: boolean, narrow: string): { shown: readonly T[]; more: string | null } {
  if (all || rows.length <= LIST_LIMIT) return { shown: rows, more: null };
  return {
    shown: rows.slice(0, LIST_LIMIT),
    more: `  ... and ${count(rows.length - LIST_LIMIT)} more. ${narrow}, or see every one: --all`,
  };
}

/** A console command typed wrong; the message is the usage line to type instead. */
export class ConsoleUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConsoleUsageError';
  }
}
