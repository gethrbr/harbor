// Images the Threads page attaches to a message.
//
// The page hands over each image's bytes (`harbor:thread-attach`); they are checked
// (a PNG, JPEG, GIF or WebP by their first bytes, at most 10 MB, at most 5) and written
// under one folder of the app's temp folder, a fresh random folder per message and a
// random name per file. The page sends the paths back with the message, and a send
// only takes paths inside that folder. A message's folder goes when its run ends;
// anything older than a day goes the next time an image is attached or the app starts.
//
// An agent that keeps no copy of an image it was handed (Cursor, OpenCode) is given a
// copy Harbor keeps instead (`KeptImages`): one file per image in the app's own folder,
// named by its SHA-256, the oldest removed once they pass 200 MB. Its chat names that
// copy, so `harbor thread --image` can show it while the copy is there.

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

/** The most images one message carries. */
export const MAX_IMAGES = 5;
/** The largest image, in bytes. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** How long an attached image is kept when its run never ended. */
export const ATTACHMENT_MAX_AGE_MS = 24 * 60 * 60_000;
/** The most the kept copies of images may take together, in bytes. */
export const KEPT_IMAGES_MAX_BYTES = 200 * 1024 * 1024;

/** The image types the box takes, by MIME type, with the file ending each is written with. */
export const IMAGE_TYPES: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/** One image as the page sends it: its MIME type and its bytes. */
export interface AttachImage {
  type: string;
  data: Uint8Array;
}

export type AttachReply = { ok: true; paths: string[] } | { ok: false; error: string };

/** The MIME type the bytes really are, from their first bytes, or null for none of the four. */
export function sniffImageType(data: Uint8Array): string | null {
  const starts = (bytes: readonly number[], at = 0): boolean => bytes.every((byte, index) => data[at + index] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts([0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return null;
}

/** The MIME type of a file Harbor wrote, by its ending. */
export function imageTypeOfPath(path: string): string | null {
  const ending = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return Object.entries(IMAGE_TYPES).find(([, each]) => each === ending)?.[0] ?? null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The bytes the page sent (a Uint8Array, or an ArrayBuffer), or null. */
function bytesOf(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

const MB = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MB`;

/** The page's images, checked, or why they cannot be attached, in a plain sentence. */
export function checkAttachRequest(request: unknown): AttachImage[] | { error: string } {
  if (!Array.isArray(request) || request.length === 0) return { error: 'Harbor could not attach this: no image was given.' };
  if (request.length > MAX_IMAGES) return { error: `A message can carry ${MAX_IMAGES} images at most.` };
  const images: AttachImage[] = [];
  for (const item of request) {
    const data = isObject(item) ? bytesOf(item['data']) : null;
    if (data === null || data.byteLength === 0) return { error: 'Harbor could not attach this: an image came without its bytes.' };
    if (data.byteLength > MAX_IMAGE_BYTES) return { error: `An image is over ${MB(MAX_IMAGE_BYTES)}. Send a smaller one.` };
    const type = sniffImageType(data);
    if (type === null) return { error: 'Harbor attaches PNG, JPEG, GIF and WebP images only.' };
    images.push({ type, data });
  }
  return images;
}

/** The images of messages being sent, under one folder of the app's temp folder. */
export class ThreadAttachments {
  readonly root: string;
  private readonly maxAgeMs: number;
  private readonly now: () => number;

  constructor(root: string, options: { maxAgeMs?: number; now?: () => number } = {}) {
    this.root = root;
    this.maxAgeMs = options.maxAgeMs ?? ATTACHMENT_MAX_AGE_MS;
    this.now = options.now ?? Date.now;
  }

  /** Write one message's images to a fresh folder; answers their absolute paths. */
  attach(request: unknown): AttachReply {
    const checked = checkAttachRequest(request);
    if ('error' in checked) return { ok: false, error: checked.error };
    this.sweep();
    try {
      const folder = join(this.root, randomUUID());
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const paths = checked.map((image) => {
        const path = join(folder, `${randomUUID()}.${IMAGE_TYPES[image.type] ?? 'png'}`);
        writeFileSync(path, image.data, { mode: 0o600, flag: 'wx' });
        return path;
      });
      return { ok: true, paths };
    } catch (err) {
      return { ok: false, error: `Harbor could not keep the image for the agent: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /**
   * Whether `path` is an image Harbor wrote: absolute, a file inside a message folder
   * right under the root (links resolved), of one of the four types, and not too big.
   */
  owns(path: unknown): path is string {
    if (typeof path !== 'string' || !isAbsolute(path) || imageTypeOfPath(path) === null) return false;
    try {
      const real = realpathSync(path);
      const inside = relative(realpathSync(this.root), real);
      if (inside === '' || inside.startsWith('..') || isAbsolute(inside) || inside.split(sep).length !== 2) return false;
      const stat = statSync(real);
      return stat.isFile() && stat.size <= MAX_IMAGE_BYTES;
    } catch {
      return false;
    }
  }

  /** Remove the folders these images are in: their run is over. */
  release(paths: readonly string[]): void {
    for (const folder of new Set(paths.filter((path) => this.owns(path)).map((path) => dirname(path)))) {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  /** Remove every message folder older than a day. */
  sweep(): void {
    let names: string[];
    try {
      names = readdirSync(this.root);
    } catch {
      return;
    }
    for (const name of names) {
      const folder = join(this.root, name);
      try {
        if (this.now() - statSync(folder).mtimeMs > this.maxAgeMs) rmSync(folder, { recursive: true, force: true });
      } catch {
        // gone already
      }
    }
  }
}

/** A kept copy's name: a SHA-256 in hex and one of the four endings. */
const KEPT_NAME = /^[0-9a-f]{64}\.(png|jpg|gif|webp)$/;

/**
 * Copies of the images Harbor handed to an agent that keeps none of its own, so the
 * chat can still show them: `<root>/<sha256>.<ending>`, the same image kept once. Each
 * use marks the copy fresh; past `maxBytes` the stalest copies go first.
 */
export class KeptImages {
  readonly root: string;
  private readonly maxBytes: number;

  constructor(root: string, options: { maxBytes?: number } = {}) {
    this.root = root;
    this.maxBytes = options.maxBytes ?? KEPT_IMAGES_MAX_BYTES;
  }

  /**
   * Keep a copy of the image at `path` (one Harbor attached), and answer the copy's
   * path. Answers `path` itself when no copy could be made: the run still gets its image.
   */
  keep(path: string): string {
    const type = imageTypeOfPath(path);
    if (type === null) return path;
    try {
      const data = readFileSync(path);
      if (data.byteLength === 0 || data.byteLength > MAX_IMAGE_BYTES || sniffImageType(data) !== type) return path;
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      const target = join(this.root, `${createHash('sha256').update(data).digest('hex')}.${IMAGE_TYPES[type] ?? 'png'}`);
      try {
        // Kept already: mark it fresh, so the cap takes older ones first.
        const now = new Date();
        utimesSync(target, now, now);
      } catch {
        const next = `${target}.${randomUUID()}.next`;
        writeFileSync(next, data, { mode: 0o600, flag: 'wx' });
        renameSync(next, target);
      }
      this.trim(target);
      return target;
    } catch {
      return path;
    }
  }

  /** Remove the stalest copies until they fit in `maxBytes`, never `keep`. */
  trim(keep?: string): void {
    let names: string[];
    try {
      names = readdirSync(this.root);
    } catch {
      return;
    }
    const files: { path: string; bytes: number; at: number }[] = [];
    for (const name of names) {
      const path = join(this.root, name);
      try {
        const stat = statSync(path);
        if (!stat.isFile()) continue;
        // A copy cut short by a crash goes at once.
        if (!KEPT_NAME.test(name)) {
          if (name.endsWith('.next')) rmSync(path, { force: true });
          continue;
        }
        files.push({ path, bytes: stat.size, at: stat.mtimeMs });
      } catch {
        // gone already
      }
    }
    let total = files.reduce((sum, file) => sum + file.bytes, 0);
    for (const file of files.sort((a, b) => a.at - b.at)) {
      if (total <= this.maxBytes) return;
      if (file.path === keep) continue;
      rmSync(file.path, { force: true });
      total -= file.bytes;
    }
  }
}
