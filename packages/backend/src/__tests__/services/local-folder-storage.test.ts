/**
 * The local edition's object store, run against a real temp folder: writes and
 * reads, conditional puts, key encoding, listing with pages, copy, purge, the
 * write lock, and the refusals for bad keys and broken files.
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  InvalidObjectKeyError,
  LocalFolderStorage,
} from '@/services/storage/local-folder-storage';
import { StorePreconditionFailedError } from '@/services/storage/object-types';

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

let dataDir: string;
let store: LocalFolderStorage;

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harbor-local-store-'));
  store = new LocalFolderStorage(dataDir);
});

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push(path.relative(dir, full));
    }
  };
  await walk(dir);
  return out;
}

describe('LocalFolderStorage', () => {
  it('reports the resolved data folder it was given', () => {
    expect(store.getDataDir()).toBe(path.resolve(dataDir));
  });

  it('falls back to HARBOR_DATA_DIR when no folder is passed', () => {
    const before = process.env.HARBOR_DATA_DIR;
    process.env.HARBOR_DATA_DIR = dataDir;
    try {
      expect(new LocalFolderStorage().getDataDir()).toBe(path.resolve(dataDir));
    } finally {
      if (before === undefined) delete process.env.HARBOR_DATA_DIR;
      else process.env.HARBOR_DATA_DIR = before;
    }
  });

  it('verifies the folder is writable and leaves no probe file behind', async () => {
    await store.verifyBucketReachable();
    expect(await fs.readdir(path.join(dataDir, 'tmp'))).toEqual([]);
  });

  it('says which folder cannot be written and how to fix it', async () => {
    const blocker = path.join(dataDir, 'a-file');
    await fs.writeFile(blocker, 'not a folder');
    const blocked = new LocalFolderStorage(blocker);
    await expect(blocked.verifyBucketReachable()).rejects.toThrow(
      /cannot be written.*Set HARBOR_DATA_DIR/
    );
  });

  it('round-trips a body with content type and metadata', async () => {
    const key = await store.uploadFile({
      key: 'atoms/rule-1.md',
      body: 'hello world',
      contentType: 'text/markdown',
      metadata: { author: 'dana' },
    });
    expect(key).toBe('atoms/rule-1.md');
    expect((await store.downloadFile(key)).toString('utf8')).toBe(
      'hello world'
    );

    const meta = await store.getFileMetadata(key);
    expect(meta.size).toBe(Buffer.byteLength('hello world'));
    expect(meta.contentType).toBe('text/markdown');
    expect(meta.metadata).toEqual({ author: 'dana' });
    expect(meta.etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(meta.lastModified).toBeInstanceOf(Date);
    expect(await store.fileExists(key)).toBe(true);
    expect(await store.headObjectEtag(key)).toBe(meta.etag);
  });

  it('accepts Uint8Array bodies and keeps binary bytes, newlines included', async () => {
    const bytes = new Uint8Array([0, 10, 255, 10, 7]);
    await store.uploadFile({ key: 'bin', body: bytes });
    expect([...(await store.downloadFile('bin'))]).toEqual([0, 10, 255, 10, 7]);
  });

  it('gives the same ETag for the same body and a different one for a change', async () => {
    await store.uploadFile({ key: 'a', body: 'x' });
    await store.uploadFile({ key: 'b', body: 'x' });
    const first = await store.headObjectEtag('a');
    expect(await store.headObjectEtag('b')).toBe(first);
    await store.uploadFile({ key: 'a', body: 'y' });
    expect(await store.headObjectEtag('a')).not.toBe(first);
  });

  it('answers missing keys with null, false, or a not-found error', async () => {
    expect(await store.getObjectWithEtag('nope')).toBeNull();
    expect(await store.headObjectEtag('nope')).toBeNull();
    expect(await store.fileExists('nope')).toBe(false);
    await expect(store.downloadFile('nope')).rejects.toMatchObject({
      code: 'OBJECT_NOT_FOUND',
      key: 'nope',
    });
    await expect(store.getFileMetadata('nope')).rejects.toMatchObject({
      code: 'OBJECT_NOT_FOUND',
    });
  });

  it('treats a key under a plain file as missing rather than crashing', async () => {
    // `objects/dir` is a plain file, so `dir/child` would need it to be a folder.
    await fs.mkdir(path.join(dataDir, 'objects'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'objects', 'dir'), 'plain file');
    expect(await store.getObjectWithEtag('dir/child')).toBeNull();
    expect(await store.headObjectEtag('dir/child')).toBeNull();
  });

  it('keeps keys that differ only by case as two objects, encoded on disk', async () => {
    await store.uploadFile({ key: 'Rule', body: 'upper' });
    await store.uploadFile({ key: 'rule', body: 'lower' });
    expect((await store.downloadFile('Rule')).toString()).toBe('upper');
    expect((await store.downloadFile('rule')).toString()).toBe('lower');
    const files = await filesUnder(path.join(dataDir, 'objects'));
    expect(files.sort()).toEqual(['^52ule.obj', 'rule.obj']);
  });

  it('round-trips unicode and spaces in keys through the listing', async () => {
    const key = 'space one/נושא café.md';
    await store.uploadFile({ key, body: 'x' });
    const listed = await store.listObjects({ prefix: 'space one/' });
    expect(listed.objects.map((object) => object.key)).toEqual([key]);
  });

  it.each([
    ['', /empty/],
    ['a\0b', /NUL/],
    ['/abs', /starts with "\/"/],
    ['a//b', /empty path segment/],
    ['a/../b', /"\.\." segment/],
    ['./a', /"\." segment/],
  ])('refuses the key %j', async (key, reason) => {
    await expect(store.uploadFile({ key, body: 'x' })).rejects.toThrow(reason);
    await expect(store.downloadFile(key)).rejects.toBeInstanceOf(
      InvalidObjectKeyError
    );
  });

  it('carries the refused key and a code on the error', () => {
    const error = new InvalidObjectKeyError('../x', 'bad');
    expect(error.code).toBe('INVALID_OBJECT_KEY');
    expect(error.key).toBe('../x');
    expect(error.name).toBe('InvalidObjectKeyError');
    expect(error.message).toBe('Object key "../x" is not allowed: bad');
  });

  describe('putObjectConditional', () => {
    it('needs exactly one of ifMatch and ifNoneMatch', async () => {
      await expect(
        store.putObjectConditional({ key: 'k', body: 'x' })
      ).rejects.toThrow(/exactly one/);
      await expect(
        store.putObjectConditional({
          key: 'k',
          body: 'x',
          ifMatch: '"abc"',
          ifNoneMatch: '*',
        })
      ).rejects.toThrow(/exactly one/);
    });

    it('creates with ifNoneMatch and refuses a second create', async () => {
      const { etag } = await store.putObjectConditional({
        key: 'manifest.json',
        body: '{}',
        contentType: 'application/json',
        ifNoneMatch: '*',
      });
      expect(await store.headObjectEtag('manifest.json')).toBe(etag);
      expect((await store.getFileMetadata('manifest.json')).contentType).toBe(
        'application/json'
      );
      await expect(
        store.putObjectConditional({
          key: 'manifest.json',
          body: '{"v":2}',
          ifNoneMatch: '*',
        })
      ).rejects.toBeInstanceOf(StorePreconditionFailedError);
      expect((await store.downloadFile('manifest.json')).toString()).toBe('{}');
    });

    it('updates with a matching ifMatch and refuses a stale one', async () => {
      const first = await store.putObjectConditional({
        key: 'm',
        body: 'v1',
        ifNoneMatch: '*',
      });
      const second = await store.putObjectConditional({
        key: 'm',
        body: 'v2',
        ifMatch: first.etag,
      });
      expect(second.etag).not.toBe(first.etag);
      await expect(
        store.putObjectConditional({
          key: 'm',
          body: 'v3',
          ifMatch: first.etag,
        })
      ).rejects.toBeInstanceOf(StorePreconditionFailedError);
      expect((await store.downloadFile('m')).toString()).toBe('v2');
    });

    it('treats ifMatch on a missing key as a failed precondition', async () => {
      await expect(
        store.putObjectConditional({ key: 'ghost', body: 'x', ifMatch: '"e"' })
      ).rejects.toBeInstanceOf(StorePreconditionFailedError);
      expect(await store.fileExists('ghost')).toBe(false);
    });

    it('lets only one of many racing creates win', async () => {
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, (_, index) =>
          store.putObjectConditional({
            key: 'race',
            body: `writer-${index}`,
            ifNoneMatch: '*',
          })
        )
      );
      const won = results.filter((result) => result.status === 'fulfilled');
      expect(won).toHaveLength(1);
      expect(await fs.readdir(path.join(dataDir, 'locks'))).toEqual([]);
    });
  });

  it('returns the body and ETag together', async () => {
    await store.uploadFile({ key: 'pair', body: 'body' });
    const result = await store.getObjectWithEtag('pair');
    expect(result?.body.toString()).toBe('body');
    expect(result?.etag).toBe(await store.headObjectEtag('pair'));
  });

  it('deletes a file, and deleting a missing one is not an error', async () => {
    await store.uploadFile({ key: 'gone', body: 'x' });
    await store.deleteFile('gone');
    expect(await store.fileExists('gone')).toBe(false);
    await expect(store.deleteFile('gone')).resolves.toBeUndefined();
  });

  it('deletes several files at once', async () => {
    await store.uploadFile({ key: 'd/1', body: 'x' });
    await store.uploadFile({ key: 'd/2', body: 'x' });
    await store.deleteFiles(['d/1', 'd/2']);
    expect((await store.listObjects({ prefix: 'd/' })).objects).toEqual([]);
  });

  describe('listObjects', () => {
    beforeEach(async () => {
      for (const key of ['w/b', 'w/a', 'w/sub/c', 'x/other', 'wz']) {
        await store.uploadFile({ key, body: key });
      }
    });

    it('lists every key under a prefix in byte order with sizes', async () => {
      const page = await store.listObjects({ prefix: 'w/' });
      expect(page.objects.map((object) => object.key)).toEqual([
        'w/a',
        'w/b',
        'w/sub/c',
      ]);
      expect(page.objects[0].size).toBe(3);
      expect(page.isTruncated).toBe(false);
      expect(page.nextContinuationToken).toBeUndefined();
    });

    it('matches a prefix that ends mid-segment', async () => {
      const page = await store.listObjects({ prefix: 'w' });
      expect(page.objects.map((object) => object.key)).toEqual([
        'w/a',
        'w/b',
        'w/sub/c',
        'wz',
      ]);
    });

    it('lists everything with no params', async () => {
      const page = await store.listObjects();
      expect(page.objects).toHaveLength(5);
    });

    it('pages with a continuation token until the end', async () => {
      const first = await store.listObjects({ prefix: 'w/', maxKeys: 2 });
      expect(first.objects.map((object) => object.key)).toEqual(['w/a', 'w/b']);
      expect(first.isTruncated).toBe(true);
      const second = await store.listObjects({
        prefix: 'w/',
        maxKeys: 2,
        continuationToken: first.nextContinuationToken,
      });
      expect(second.objects.map((object) => object.key)).toEqual(['w/sub/c']);
      expect(second.isTruncated).toBe(false);
    });

    it('returns nothing for a prefix with an empty or dot segment', async () => {
      expect((await store.listObjects({ prefix: '../' })).objects).toEqual([]);
      expect((await store.listObjects({ prefix: 'w//' })).objects).toEqual([]);
    });

    it('returns nothing for a prefix whose folder does not exist', async () => {
      expect((await store.listObjects({ prefix: 'missing/' })).objects).toEqual(
        []
      );
    });

    it('ignores stray files that are not objects', async () => {
      await fs.writeFile(path.join(dataDir, 'objects', 'w', 'notes.txt'), 'x');
      const page = await store.listObjects({ prefix: 'w/' });
      expect(page.objects).toHaveLength(3);
    });
  });

  it('purges every object under a prefix across pages', async () => {
    for (let index = 0; index < 5; index += 1) {
      await store.uploadFile({ key: `p/${index}`, body: 'x' });
    }
    await store.uploadFile({ key: 'keep', body: 'x' });
    expect(await store.purgePrefix('p/')).toBe(5);
    expect(await store.fileExists('keep')).toBe(true);
    expect(await store.purgePrefix('p/')).toBe(0);
  });

  describe('copyFile', () => {
    it('copies body, content type and metadata', async () => {
      await store.uploadFile({
        key: 'src',
        body: 'copy me',
        contentType: 'text/plain',
        metadata: { a: '1' },
      });
      await store.copyFile({ sourceKey: 'src', destinationKey: 'dst/one' });
      expect((await store.downloadFile('dst/one')).toString()).toBe('copy me');
      const meta = await store.getFileMetadata('dst/one');
      expect(meta.contentType).toBe('text/plain');
      expect(meta.metadata).toEqual({ a: '1' });
    });

    it('replaces metadata when the caller gives new metadata', async () => {
      await store.uploadFile({ key: 'src', body: 'x', metadata: { a: '1' } });
      await store.copyFile({
        sourceKey: 'src',
        destinationKey: 'dst',
        metadata: { b: '2' },
      });
      expect((await store.getFileMetadata('dst')).metadata).toEqual({ b: '2' });
    });

    it('refuses a source bucket and a missing source', async () => {
      await expect(
        store.copyFile({
          sourceKey: 'src',
          destinationKey: 'dst',
          sourceBucket: 'other',
        })
      ).rejects.toThrow(/no buckets/);
      await expect(
        store.copyFile({ sourceKey: 'missing', destinationKey: 'dst' })
      ).rejects.toMatchObject({ code: 'OBJECT_NOT_FOUND' });
    });
  });

  it('refuses to read a stored file with no header line', async () => {
    await fs.mkdir(path.join(dataDir, 'objects'), { recursive: true });
    await fs.writeFile(
      path.join(dataDir, 'objects', 'broken.obj'),
      'no newline'
    );
    await expect(store.downloadFile('broken')).rejects.toThrow(/has no header/);
    await expect(store.headObjectEtag('broken')).rejects.toThrow(
      /has no header/
    );
  });

  it('reads a header longer than one read chunk', async () => {
    const metadata = { long: 'v'.repeat(6000) };
    await store.uploadFile({ key: 'wide', body: 'b', metadata });
    expect((await store.getFileMetadata('wide')).metadata).toEqual(metadata);
  });

  it('removes a stale lock left by a dead writer and writes anyway', async () => {
    await store.uploadFile({ key: 'locked', body: 'v1' });
    const locks = path.join(dataDir, 'locks');
    const lock = path.join(
      locks,
      `${createHash('sha256').update('locked').digest('hex')}.lock`
    );
    await fs.writeFile(lock, '');
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lock, old, old);
    await store.uploadFile({ key: 'locked', body: 'v2' });
    expect((await store.downloadFile('locked')).toString()).toBe('v2');
    expect(await fs.readdir(locks)).toEqual([]);
  });

  it('waits for a held lock and writes once it is released', async () => {
    await store.uploadFile({ key: 'held', body: 'v1' });
    const lock = path.join(
      dataDir,
      'locks',
      `${createHash('sha256').update('held').digest('hex')}.lock`
    );
    await fs.writeFile(lock, '');
    const write = store.uploadFile({ key: 'held', body: 'v2' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await store.downloadFile('held')).toString()).toBe('v1');
    await fs.rm(lock);
    await write;
    expect((await store.downloadFile('held')).toString()).toBe('v2');
  });

  it('gives up on a fresh lock after the wait and names the lock file', async () => {
    await fs.mkdir(path.join(dataDir, 'locks'), { recursive: true });
    const lock = path.join(
      dataDir,
      'locks',
      `${createHash('sha256').update('stuck').digest('hex')}.lock`
    );
    await fs.writeFile(lock, '');
    const realNow = Date.now;
    let calls = 0;
    // Each clock read moves 3 seconds, so the 10 second wait runs out after a
    // few retries while the lock file itself stays fresh on disk.
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => {
      calls += 1;
      return realNow() + calls * 3_000;
    });
    try {
      await fs.utimes(
        lock,
        new Date(realNow() + 120_000),
        new Date(realNow() + 120_000)
      );
      await expect(
        store.uploadFile({ key: 'stuck', body: 'x' })
      ).rejects.toThrow(/Timed out after 10s waiting to write key "stuck"/);
    } finally {
      spy.mockRestore();
    }
  });
});
