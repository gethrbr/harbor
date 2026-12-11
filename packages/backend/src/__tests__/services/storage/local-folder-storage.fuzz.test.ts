// Property tests for the local edition's object store. Its keys name files on disk, so
// any key must either be refused or map to a file of its own inside the data folder:
// nothing written may land outside it, and two different keys may never share a file.

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import fc from 'fast-check';

import {
  InvalidObjectKeyError,
  LocalFolderStorage,
} from '@/services/storage/local-folder-storage';

let scratch = '';

beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), 'harbor-storage-fuzz-'));
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A fresh store in its own folder, with a sibling folder that must stay empty. */
function freshStore(): {
  store: LocalFolderStorage;
  dataDir: string;
  sibling: string;
} {
  const parent = mkdtempSync(path.join(scratch, 'run-'));
  const dataDir = path.join(parent, 'data');
  const sibling = path.join(parent, 'outside');
  return { store: new LocalFolderStorage(dataDir), dataDir, sibling };
}

/** Every entry under `dir`, or none when it does not exist. */
function entriesUnder(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true }).map(String);
  } catch {
    return [];
  }
}

/** Key segments that probe the encoding: dots, slashes, separators, case and the file suffix. */
const segment: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom(
    '.',
    '..',
    '...',
    '',
    'a',
    'A',
    'a.obj',
    '.obj',
    'obj',
    '^2e',
    '%2e',
    '\\',
    '..\\x',
    '~'
  ),
  fc.stringMatching(/^[a-zA-Z0-9._^-]{1,6}$/),
  fc.string({ maxLength: 6, unit: 'grapheme' })
);

const anyKey: fc.Arbitrary<string> = fc.oneof(
  fc
    .array(segment, { minLength: 1, maxLength: 4 })
    .map((parts) => parts.join('/')),
  fc.string({ maxLength: 40 }),
  fc
    .array(segment, { minLength: 1, maxLength: 3 })
    .map((parts) => `/${parts.join('/')}`)
);

describe('LocalFolderStorage: any key is refused or stays inside the data folder', () => {
  it('a written key reads back, lists as itself, and writes nothing outside', async () => {
    await fc.assert(
      fc.asyncProperty(
        anyKey,
        fc.uint8Array({ maxLength: 64 }),
        async (key, bytes) => {
          const { store, dataDir, sibling } = freshStore();
          const body = Buffer.from(bytes);
          try {
            await store.uploadFile({ key, body });
          } catch (error) {
            expect(error).toBeInstanceOf(InvalidObjectKeyError);
            expect(entriesUnder(path.join(dataDir, 'objects'))).toEqual([]);
            return;
          }
          expect(entriesUnder(sibling)).toEqual([]);
          expect(await store.downloadFile(key)).toEqual(body);
          const listed = await store.listObjects();
          expect(listed.objects.map((object) => object.key)).toEqual([key]);
          // Every file is under the data folder's own `objects`, `tmp` or `locks`.
          for (const entry of entriesUnder(dataDir)) {
            expect(['objects', 'tmp', 'locks']).toContain(
              entry.split(path.sep)[0]
            );
          }
        }
      ),
      { numRuns: 60 }
    );
  });

  it('distinct keys keep distinct bodies (the last write of each wins)', async () => {
    const keyPart = fc.constantFrom('a', 'A', 'b', 'a.obj', 'b.obj', 'x');
    const shortKey = fc
      .array(keyPart, { minLength: 1, maxLength: 3 })
      .map((parts) => parts.join('/'));
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(shortKey, fc.string({ maxLength: 8 })), {
          minLength: 1,
          maxLength: 6,
        }),
        async (writes) => {
          const { store } = freshStore();
          const model = new Map<string, string>();
          for (const [key, text] of writes) {
            try {
              await store.uploadFile({ key, body: text });
            } catch (error) {
              // The one refusal these keys can meet: a folder named like an object's own file.
              expect(error).toBeInstanceOf(InvalidObjectKeyError);
              expect(
                key
                  .split('/')
                  .slice(0, -1)
                  .some((part) => part.endsWith('.obj'))
              ).toBe(true);
              continue;
            }
            model.set(key, text);
          }
          for (const [key, text] of model) {
            expect((await store.downloadFile(key)).toString('utf8')).toBe(text);
          }
          const listed = (await store.listObjects()).objects
            .map((object) => object.key)
            .sort();
          expect(listed).toEqual([...model.keys()].sort());
        }
      ),
      { numRuns: 60 }
    );
  });
});
