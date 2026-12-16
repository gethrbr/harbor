/**
 * Another program's database opened read-only (`read-only-sqlite.ts`). The failure it
 * works around comes from macOS's own SQLite, which the installed, Bun-compiled `harbor`
 * uses: a WAL database whose `-wal` and `-shm` files are gone (the program closed it)
 * cannot be read by a read-only connection. Node bundles a SQLite that reads it, so that
 * build is stood in for here, and the reopened read runs on the real `node:sqlite`.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readOnlyOpener, readOnlySqlite, type ReadOnlyDb, type ReadOnlyDbCtor } from '../read-only-sqlite.js';

const hasSqlite = await import('node:sqlite').then(
  () => true,
  () => false
);

/** A SQLite like macOS's: any path without `immutable=1` fails its first read with `failure`. */
function systemSqlite(failure: string, opened: string[]): ReadOnlyDbCtor {
  return class implements ReadOnlyDb {
    private readonly path: string;
    constructor(path: string) {
      this.path = path;
      opened.push(path);
    }
    prepare() {
      return {
        all: (): unknown[] => {
          if (!this.path.includes('immutable=1')) throw new Error(failure);
          return [{ n: 1 }];
        },
      };
    }
    close(): void {}
  };
}

describe('readOnlyOpener', () => {
  it('reopens a database a read-only connection cannot reach as immutable', () => {
    const opened: string[] = [];
    const open = readOnlyOpener(systemSqlite('unable to open database file', opened));
    const db = open('/home/me/.gemini/antigravity-cli/conversation_summaries.db');
    expect(db.prepare('SELECT 1').all()).toEqual([{ n: 1 }]);
    expect(opened).toEqual([
      '/home/me/.gemini/antigravity-cli/conversation_summaries.db',
      'file:///home/me/.gemini/antigravity-cli/conversation_summaries.db?mode=ro&immutable=1',
    ]);
  });

  it('says any other failure as it is, without reopening', () => {
    const opened: string[] = [];
    const open = readOnlyOpener(systemSqlite('file is not a database', opened));
    expect(() => open('/tmp/x.db')).toThrow('file is not a database');
    expect(opened).toHaveLength(1);
  });

  it('escapes a path a URI would misread', () => {
    const opened: string[] = [];
    readOnlyOpener(systemSqlite('unable to open database file', opened))('/tmp/a b#1?.db');
    expect(opened[1]).toBe('file:///tmp/a%20b%231%3F.db?mode=ro&immutable=1');
  });
});

describe.runIf(hasSqlite)('readOnlySqlite on node:sqlite', () => {
  let dir = '';
  afterEach(() => {
    if (dir !== '') rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('reads a WAL database whose program closed it, and the immutable open writes nothing beside it', async () => {
    dir = mkdtempSync(join(tmpdir(), 'harbor-ro-sqlite-'));
    const file = join(dir, 'chats.db');
    const { DatabaseSync } = (await import('node:sqlite')) as unknown as {
      DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void };
    };
    const writer = new DatabaseSync(file);
    writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE chat (id TEXT); INSERT INTO chat VALUES ('a');");
    // The last connection closing checkpoints and deletes `-wal` and `-shm`.
    writer.close();
    expect(existsSync(`${file}-wal`)).toBe(false);

    const open = await readOnlySqlite();
    expect(open).not.toBeNull();
    const db = open!(file);
    expect(db.prepare('SELECT id FROM chat').all()).toEqual([{ id: 'a' }]);
    db.close();

    const immutable = new (DatabaseSync as unknown as ReadOnlyDbCtor)(`file://${file}?mode=ro&immutable=1`, { readOnly: true });
    expect(immutable.prepare('SELECT id FROM chat').all()).toEqual([{ id: 'a' }]);
    immutable.close();
  });
});
