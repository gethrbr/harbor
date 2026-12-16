// Another program's SQLite database (Antigravity CLI's chat list, OpenCode's sessions),
// opened read-only through `node:sqlite`, for the readers that list and read their chats.
//
// Both keep their database in WAL mode, and SQLite deletes the `-wal` and `-shm` files when
// the program's last connection closes. A read-only connection may not make them again, so
// on SQLite builds that will not read WAL without them, every query then fails with "unable
// to open database file". The installed `harbor` is compiled with Bun, which uses macOS's own
// SQLite and is such a build; Node bundles one that is not. So the installed CLI found no
// Antigravity chat whenever agy was not running, and the Threads page fell back to the short
// copy of each reply its hooks kept, cut with "…" (Roei, 2026-12-16).
//
// With no `-wal` file the main file holds every write, so that case reopens it as
// `immutable`: read without the WAL and without locks, and nothing is written next to it.

import { pathToFileURL } from 'node:url';

export interface ReadOnlyStatement {
  all(...params: unknown[]): unknown[];
}

export interface ReadOnlyDb {
  prepare(sql: string): ReadOnlyStatement;
  close(): void;
}

export interface ReadOnlyOptions {
  /** How long a read waits on the other program's write lock, in ms. */
  readonly timeout?: number;
}

export type ReadOnlyDbCtor = new (path: string, options: { readOnly: boolean; timeout?: number }) => ReadOnlyDb;

/** Opens `file` read-only; throws when it cannot be opened at all. */
export type OpenReadOnly = (file: string, options?: ReadOnlyOptions) => ReadOnlyDb;

/** What SQLite says when a read-only connection cannot reach a WAL database's `-shm` file. */
const CANT_OPEN = /unable to open database file/i;

/**
 * {@link OpenReadOnly} over `Ctor` (`node:sqlite`'s `DatabaseSync`; a test passes its own).
 * The first read is made here, so a database a read-only connection cannot reach is
 * reopened as `immutable` before the caller asks anything.
 */
export function readOnlyOpener(Ctor: ReadOnlyDbCtor): OpenReadOnly {
  return (file, options = {}) => {
    const settings = { readOnly: true, ...(options.timeout === undefined ? {} : { timeout: options.timeout }) };
    const db = new Ctor(file, settings);
    try {
      db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').all();
      return db;
    } catch (error) {
      db.close();
      if (!(error instanceof Error) || !CANT_OPEN.test(error.message)) throw error;
    }
    return new Ctor(`${pathToFileURL(file).href}?mode=ro&immutable=1`, settings);
  };
}

/** {@link OpenReadOnly} on `node:sqlite`, or null on a Node without it (before 22.5). */
export async function readOnlySqlite(): Promise<OpenReadOnly | null> {
  try {
    const mod = (await import('node:sqlite')) as unknown as { DatabaseSync?: ReadOnlyDbCtor };
    return mod.DatabaseSync === undefined ? null : readOnlyOpener(mod.DatabaseSync);
  } catch {
    return null;
  }
}
