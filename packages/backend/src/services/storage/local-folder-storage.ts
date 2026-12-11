import { createHash, randomBytes } from 'node:crypto';
import { type Dirent, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import logger from '@/lib/utils/logger';

import type { ObjectStorage } from './object-storage';
import {
  StorePreconditionFailedError,
  type CopyObjectParams,
  type GetObjectWithEtagResult,
  type ListObjectsParams,
  type ListObjectsResponse,
  type PutObjectConditionalParams,
  type StoredObject as ObjectMetadata,
  type UploadFileParams,
} from './object-types';

/**
 * The local edition's object store: the object store's object methods on a folder.
 *
 * The knowledge graph writes atoms and manifests through {@link ObjectStorage};
 * this keeps them on disk so the graph service runs unchanged with no bucket.
 *
 * Layout under the data folder (`HARBOR_DATA_DIR`, default `~/.harbor/data`):
 * - `objects/`: one file per object. The first line is a JSON header (ETag,
 *   content type, metadata), the rest is the body. One file, so a rename swaps
 *   body and ETag together and a reader never sees one without the other.
 * - `tmp/`: every write lands here first, is flushed, then renamed into place,
 *   so a crash leaves the old object or the new one, never half of either.
 * - `locks/`: one lock file per key while it is written. Conditional writes
 *   hold across processes because of it (the MCP server is a second process).
 *
 * Keys are encoded one segment at a time: `a-z 0-9 . _ -` stay, every other
 * byte becomes `^` and two hex digits. So `Rule` and `rule` stay two objects on
 * a case-insensitive disk (APFS), and no key can name a path outside the folder.
 */

const HEADER_END = 0x0a; // '\n'
const OBJECT_SUFFIX = '.obj';
const LOCK_WAIT_MS = 10_000;
/** A lock older than this was left by a process that died mid-write. */
const LOCK_STALE_MS = 30_000;
const DEFAULT_MAX_KEYS = 1000;

interface ObjectHeader {
  etag: string;
  contentType?: string;
  metadata?: Record<string, string>;
}

interface StoredObject {
  header: ObjectHeader;
  body: Buffer;
}

/** Where the local edition keeps its data when `HARBOR_DATA_DIR` is unset. */
function defaultDataDir(): string {
  return path.join(os.homedir(), '.harbor', 'data');
}

/** Thrown for a key the store refuses to map to a file. */
export class InvalidObjectKeyError extends Error {
  readonly code = 'INVALID_OBJECT_KEY';
  constructor(
    public readonly key: string,
    reason: string
  ) {
    super(`Object key "${key}" is not allowed: ${reason}`);
    this.name = 'InvalidObjectKeyError';
  }
}

/** Thrown by reads that need the object (`downloadFile`, `getFileMetadata`, `copyFile`). */
class ObjectNotFoundError extends Error {
  readonly code = 'OBJECT_NOT_FOUND';
  constructor(public readonly key: string) {
    super(`No object at key "${key}" in the local data folder`);
    this.name = 'ObjectNotFoundError';
  }
}

const isKeptByte = (byte: number): boolean =>
  (byte >= 0x61 && byte <= 0x7a) || // a-z
  (byte >= 0x30 && byte <= 0x39) || // 0-9
  byte === 0x2e || // .
  byte === 0x5f || // _
  byte === 0x2d; // -

function encodeSegment(segment: string): string {
  let out = '';
  for (const byte of Buffer.from(segment, 'utf8')) {
    out += isKeptByte(byte)
      ? String.fromCharCode(byte)
      : `^${byte.toString(16).padStart(2, '0')}`;
  }
  return out;
}

function decodeSegment(encoded: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i += 1) {
    if (encoded[i] === '^') {
      bytes.push(parseInt(encoded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(encoded.charCodeAt(i));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function assertValidKey(key: string): void {
  if (typeof key !== 'string' || key.length === 0) {
    throw new InvalidObjectKeyError(String(key), 'it is empty');
  }
  if (key.includes('\0')) {
    throw new InvalidObjectKeyError(key, 'it contains a NUL byte');
  }
  if (key.startsWith('/')) {
    throw new InvalidObjectKeyError(key, 'it starts with "/"');
  }
  const segments = key.split('/');
  segments.forEach((segment, at) => {
    if (segment === '') {
      throw new InvalidObjectKeyError(key, 'it has an empty path segment');
    }
    if (segment === '.' || segment === '..') {
      throw new InvalidObjectKeyError(key, `it has a "${segment}" segment`);
    }
    // Key `a` is stored in the file `a.obj`, so a folder named `a.obj` (key
    // `a.obj/b`) would be the same path, and the two keys would break each other.
    if (at < segments.length - 1 && segment.endsWith(OBJECT_SUFFIX)) {
      throw new InvalidObjectKeyError(
        key,
        `a folder segment ends in "${OBJECT_SUFFIX}", the ending of an object's own file`
      );
    }
  });
}

const md5Etag = (body: Buffer): string =>
  `"${createHash('md5').update(body).digest('hex')}"`;

const toBuffer = (body: Buffer | Uint8Array | string): Buffer =>
  typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body);

const isErrno = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === code;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Byte order, which is the order object-store lists keys in. */
const compareKeys = (a: string, b: string): number =>
  Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

export class LocalFolderStorage implements ObjectStorage {
  private readonly root: string;
  private readonly objectsDir: string;
  private readonly tmpDir: string;
  private readonly locksDir: string;

  constructor(
    dataDir: string = process.env.HARBOR_DATA_DIR || defaultDataDir()
  ) {
    this.root = path.resolve(dataDir);
    this.objectsDir = path.join(this.root, 'objects');
    this.tmpDir = path.join(this.root, 'tmp');
    this.locksDir = path.join(this.root, 'locks');
  }

  /** The data folder this store writes to. */
  getDataDir(): string {
    return this.root;
  }

  async verifyBucketReachable(): Promise<void> {
    const probe = path.join(
      this.tmpDir,
      `probe-${randomBytes(6).toString('hex')}`
    );
    try {
      await this.ensureDirs();
      await fs.writeFile(probe, 'ok');
      await fs.unlink(probe);
      logger.info('Local data folder writable', { dataDir: this.root });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `The local data folder "${this.root}" cannot be written: ${reason}. Set HARBOR_DATA_DIR to a folder this process can write, or fix the folder's permissions.`
      );
    }
  }

  async uploadFile(params: UploadFileParams): Promise<string> {
    const body = toBuffer(params.body);
    await this.withLock(params.key, () =>
      this.writeObject(params.key, body, {
        contentType: params.contentType,
        metadata: params.metadata,
      })
    );
    return params.key;
  }

  async putObjectConditional(
    params: PutObjectConditionalParams
  ): Promise<{ etag: string }> {
    if (
      (params.ifMatch && params.ifNoneMatch) ||
      (!params.ifMatch && !params.ifNoneMatch)
    ) {
      throw new Error(
        'putObjectConditional requires exactly one of ifMatch or ifNoneMatch'
      );
    }
    const body = toBuffer(params.body);
    return this.withLock(params.key, async () => {
      const current = await this.readHeader(params.key);
      if (params.ifNoneMatch === '*' && current) {
        throw new StorePreconditionFailedError(params.key);
      }
      // the object store answers a missing key here with NoSuchKey rather than 412. Treating
      // it as a failed precondition sends the caller back to re-read, where it
      // sees "no object" and takes the create path.
      if (params.ifMatch && current?.etag !== params.ifMatch) {
        throw new StorePreconditionFailedError(params.key);
      }
      const etag = await this.writeObject(params.key, body, {
        contentType: params.contentType,
      });
      return { etag };
    });
  }

  async getObjectWithEtag(
    key: string
  ): Promise<GetObjectWithEtagResult | null> {
    const stored = await this.readObject(key);
    return stored ? { body: stored.body, etag: stored.header.etag } : null;
  }

  async headObjectEtag(key: string): Promise<string | null> {
    const header = await this.readHeader(key);
    return header?.etag ?? null;
  }

  async downloadFile(key: string): Promise<Buffer> {
    const stored = await this.readObject(key);
    if (!stored) throw new ObjectNotFoundError(key);
    return stored.body;
  }

  async deleteFile(key: string): Promise<void> {
    const file = this.objectPath(key);
    await this.withLock(key, async () => {
      try {
        await fs.unlink(file);
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) throw error;
      }
    });
  }

  async deleteFiles(keys: string[]): Promise<void> {
    await Promise.all(keys.map((key) => this.deleteFile(key)));
  }

  async purgePrefix(prefix: string): Promise<number> {
    let continuationToken: string | undefined;
    let deleted = 0;
    do {
      const page = await this.listObjects({
        prefix,
        continuationToken,
        maxKeys: DEFAULT_MAX_KEYS,
      });
      if (page.objects.length > 0) {
        await this.deleteFiles(page.objects.map((object) => object.key));
        deleted += page.objects.length;
      }
      continuationToken = page.isTruncated
        ? page.nextContinuationToken
        : undefined;
    } while (continuationToken);
    return deleted;
  }

  async fileExists(key: string): Promise<boolean> {
    return (await this.readHeader(key)) !== null;
  }

  async getFileMetadata(key: string): Promise<ObjectMetadata> {
    const file = this.objectPath(key);
    const header = await this.readHeader(key);
    if (!header) throw new ObjectNotFoundError(key);
    const stat = await fs.stat(file);
    const headerBytes = Buffer.byteLength(JSON.stringify(header)) + 1;
    return {
      key,
      size: stat.size - headerBytes,
      lastModified: new Date(stat.mtimeMs),
      etag: header.etag,
      contentType: header.contentType,
      metadata: header.metadata,
    };
  }

  async listObjects(
    params: ListObjectsParams = {}
  ): Promise<ListObjectsResponse> {
    const prefix = params.prefix ?? '';
    const maxKeys = params.maxKeys || DEFAULT_MAX_KEYS;
    const after = params.continuationToken
      ? Buffer.from(params.continuationToken, 'base64url').toString('utf8')
      : undefined;

    const keys = (await this.walkKeys(prefix))
      .filter((key) => key.startsWith(prefix))
      .filter((key) => after === undefined || compareKeys(key, after) > 0)
      .sort(compareKeys);

    const pageKeys = keys.slice(0, maxKeys);
    const objects: ObjectMetadata[] = [];
    for (const key of pageKeys) {
      // A key deleted between the walk and here is skipped, as a list racing
      // a delete in the object store may or may not show it.
      try {
        const meta = await this.getFileMetadata(key);
        objects.push({
          key,
          size: meta.size,
          lastModified: meta.lastModified,
          etag: meta.etag,
        });
      } catch (error) {
        if (!(error instanceof ObjectNotFoundError)) throw error;
      }
    }

    const isTruncated = keys.length > maxKeys;
    const lastKey = pageKeys[pageKeys.length - 1];
    return {
      objects,
      isTruncated,
      nextContinuationToken:
        isTruncated && lastKey
          ? Buffer.from(lastKey, 'utf8').toString('base64url')
          : undefined,
    };
  }

  async copyFile(params: CopyObjectParams): Promise<void> {
    if (params.sourceBucket) {
      throw new Error(
        'copyFile: the local data folder has no buckets, so sourceBucket must be unset'
      );
    }
    const source = await this.readObject(params.sourceKey);
    if (!source) throw new ObjectNotFoundError(params.sourceKey);
    await this.withLock(params.destinationKey, () =>
      this.writeObject(params.destinationKey, source.body, {
        contentType: source.header.contentType,
        metadata: params.metadata ?? source.header.metadata,
      })
    );
  }

  // ───────────────────────────── internals ─────────────────────────────

  private async ensureDirs(): Promise<void> {
    await Promise.all(
      [this.objectsDir, this.tmpDir, this.locksDir].map((dir) =>
        fs.mkdir(dir, { recursive: true })
      )
    );
  }

  /** The object's file. Validates the key, so every public method does too. */
  private objectPath(key: string): string {
    assertValidKey(key);
    const segments = key.split('/').map(encodeSegment);
    const last = segments.pop() as string;
    const file = path.join(
      this.objectsDir,
      ...segments,
      `${last}${OBJECT_SUFFIX}`
    );
    // Belt and braces: the encoding cannot produce `..`, but prove it.
    if (!file.startsWith(this.objectsDir + path.sep)) {
      throw new InvalidObjectKeyError(
        key,
        'it resolves outside the data folder'
      );
    }
    return file;
  }

  /** Write body and header to a temp file, flush it, rename it into place. Returns the ETag. */
  private async writeObject(
    key: string,
    body: Buffer,
    meta: Omit<ObjectHeader, 'etag'>
  ): Promise<string> {
    const file = this.objectPath(key);
    await this.ensureDirs();
    await fs.mkdir(path.dirname(file), { recursive: true });

    const etag = md5Etag(body);
    const header: ObjectHeader = {
      etag,
      ...(meta.contentType && { contentType: meta.contentType }),
      ...(meta.metadata && { metadata: meta.metadata }),
    };
    const tmp = path.join(
      this.tmpDir,
      `${randomBytes(12).toString('hex')}.tmp`
    );
    const handle = await fs.open(tmp, 'w');
    try {
      await handle.writeFile(
        Buffer.concat([
          Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'),
          body,
        ])
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.rename(tmp, file);
    } catch (error) {
      await fs.rm(tmp, { force: true });
      throw error;
    }
    return etag;
  }

  private async readObject(key: string): Promise<StoredObject | null> {
    const file = this.objectPath(key);
    let raw: Buffer;
    try {
      raw = await fs.readFile(file);
    } catch (error) {
      if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return null;
      throw error;
    }
    const end = raw.indexOf(HEADER_END);
    if (end < 0) {
      throw new Error(
        `The stored object for key "${key}" has no header: ${file}`
      );
    }
    return {
      header: JSON.parse(raw.subarray(0, end).toString('utf8')) as ObjectHeader,
      body: raw.subarray(end + 1),
    };
  }

  /** Read only the header line, so an ETag probe does not load the body. */
  private async readHeader(key: string): Promise<ObjectHeader | null> {
    const file = this.objectPath(key);
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(file, 'r');
    } catch (error) {
      if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return null;
      throw error;
    }
    try {
      const chunks: Buffer[] = [];
      let position = 0;
      for (;;) {
        const chunk = Buffer.alloc(4096);
        const { bytesRead } = await handle.read(
          chunk,
          0,
          chunk.length,
          position
        );
        if (bytesRead === 0) {
          throw new Error(
            `The stored object for key "${key}" has no header: ${file}`
          );
        }
        const slice = chunk.subarray(0, bytesRead);
        const end = slice.indexOf(HEADER_END);
        if (end >= 0) {
          chunks.push(slice.subarray(0, end));
          return JSON.parse(
            Buffer.concat(chunks).toString('utf8')
          ) as ObjectHeader;
        }
        chunks.push(slice);
        position += bytesRead;
      }
    } finally {
      await handle.close();
    }
  }

  /** Every stored key that could start with `prefix`, unsorted. */
  private async walkKeys(prefix: string): Promise<string[]> {
    // Start at the deepest folder the prefix names in full, not at the root.
    const fullSegments = prefix.split('/').slice(0, -1);
    if (
      fullSegments.some(
        (segment) => segment === '' || segment === '.' || segment === '..'
      )
    ) {
      return [];
    }
    const startDir = path.join(
      this.objectsDir,
      ...fullSegments.map(encodeSegment)
    );
    const keys: string[] = [];

    const walk = async (dir: string, keyPrefix: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return;
        throw error;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          await walk(
            path.join(dir, entry.name),
            `${keyPrefix}${decodeSegment(entry.name)}/`
          );
        } else if (entry.isFile() && entry.name.endsWith(OBJECT_SUFFIX)) {
          keys.push(
            `${keyPrefix}${decodeSegment(entry.name.slice(0, -OBJECT_SUFFIX.length))}`
          );
        }
      }
    };

    await walk(
      startDir,
      fullSegments.length > 0 ? `${fullSegments.join('/')}/` : ''
    );
    return keys;
  }

  /**
   * Run `work` holding the key's lock file. `open(..., 'wx')` fails when the
   * file exists, so two processes cannot both hold it.
   */
  private async withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    assertValidKey(key);
    await this.ensureDirs();
    const lock = path.join(
      this.locksDir,
      `${createHash('sha256').update(key).digest('hex')}.lock`
    );
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const handle = await fs.open(lock, 'wx');
        await handle.close();
        break;
      } catch (error) {
        if (!isErrno(error, 'EEXIST')) throw error;
      }
      const stat = await fs.stat(lock).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        logger.warn('Removing a stale lock in the local data folder', { key });
        await fs.rm(lock, { force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out after ${LOCK_WAIT_MS / 1000}s waiting to write key "${key}" in the local data folder. If no other Harbor process is running, delete ${lock}.`
        );
      }
      await sleep(5 + Math.floor(Math.random() * 15));
    }
    try {
      return await work();
    } finally {
      await fs.rm(lock, { force: true });
    }
  }
}
