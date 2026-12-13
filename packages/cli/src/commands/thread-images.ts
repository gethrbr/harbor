// The images a person put in their messages, for `harbor thread`.
//
// `harbor thread <id> --json` says only what each image is (a ref, its type, its size
// and, when the first bytes tell, its width and height), never its bytes, so a chat
// full of screenshots stays a small answer. `harbor thread <id> --image <ref>` prints
// one image's bytes: it reads the same transcript again and answers only an image that
// one of the person's messages in it holds, so a ref never names any other file.
//
// Where the bytes are: Claude Code keeps them in the transcript as base64 image blocks;
// Codex keeps a data URL on an `input_image` part, or (some versions) a local file's
// path. A path is read only when it is a file, of one of the four image types by its
// first bytes, and at most 10 MB.

import { createHash } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The image types shown, by MIME type. */
export const THREAD_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** The largest image whose bytes are printed. */
export const THREAD_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** The most images one message lists: the first ones. */
export const THREAD_IMAGES_PER_MESSAGE_MAX = 20;

/** How much of an image is read to find its width and height. */
const HEAD_BYTES = 64 * 1024;

/** One image in a person's message, as `--json` lists it. */
export interface ThreadImage {
  /** Names the image in this thread: `harbor thread <id> --image <ref>` prints its bytes. 32 hex digits. */
  readonly ref: string;
  /** Its MIME type: what its first bytes are when they were read, else what the transcript says. */
  readonly mediaType: string;
  /** Its size in bytes, or null when its file is no longer on this computer. */
  readonly bytes: number | null;
  /** In pixels, when its first bytes say; else null. */
  readonly width: number | null;
  readonly height: number | null;
}

/** Where an image's bytes are: in the transcript as base64, or in a file it names. */
export type ImageSource =
  | { readonly kind: 'data'; readonly mediaType: string; readonly base64: string }
  | { readonly kind: 'path'; readonly path: string };

/** An image's bytes, checked, for `--image`. */
export interface ThreadImageData {
  readonly ref: string;
  readonly mediaType: string;
  readonly bytes: number;
  /** Base64. */
  readonly data: string;
}

/** Why an image's bytes cannot be printed, in plain words. */
export class ThreadImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ThreadImageError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A ref as `--image` takes it. */
export function validImageRef(ref: unknown): ref is string {
  return typeof ref === 'string' && /^[0-9a-f]{32}$/.test(ref);
}

/** The ref of an image: a hash of where its bytes are, the same each time the transcript is read. */
export function imageRef(source: ImageSource): string {
  const hash = createHash('sha256');
  hash.update(source.kind === 'data' ? `data\0${source.base64}` : `path\0${source.path}`);
  return hash.digest('hex').slice(0, 32);
}

const DATA_URL = /^data:(image\/[A-Za-z0-9.+-]+);base64,/;

/** An image named by a URL or path: a base64 data URL, a `file://` URL, or an absolute path. Else null. */
function sourceOfUrl(url: unknown): ImageSource | null {
  if (typeof url !== 'string' || url === '') return null;
  const data = DATA_URL.exec(url);
  if (data !== null) return { kind: 'data', mediaType: data[1]!.toLowerCase(), base64: url.slice(data[0].length) };
  if (url.startsWith('file://')) {
    try {
      return { kind: 'path', path: fileURLToPath(url) };
    } catch {
      return null;
    }
  }
  return isAbsolute(url) && imageTypeOfPath(url) !== null ? { kind: 'path', path: url } : null;
}

/** The images in a Claude Code user line's content: its base64 image blocks, in order. */
export function claudeImageSources(content: readonly unknown[]): ImageSource[] {
  const sources: ImageSource[] = [];
  for (const block of content) {
    if (!isRecord(block) || block['type'] !== 'image' || !isRecord(block['source'])) continue;
    const source = block['source'];
    if (source['type'] === 'base64' && typeof source['data'] === 'string' && source['data'] !== '') {
      const mediaType = typeof source['media_type'] === 'string' ? source['media_type'].toLowerCase() : 'application/octet-stream';
      sources.push({ kind: 'data', mediaType, base64: source['data'] });
    }
  }
  return sources.slice(0, THREAD_IMAGES_PER_MESSAGE_MAX);
}

/** The images in a Codex user message's content: `input_image` parts (a data URL or a local file) and `local_image` parts. */
export function codexImageSources(content: readonly unknown[]): ImageSource[] {
  const sources: ImageSource[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    const source =
      part['type'] === 'input_image' ? sourceOfUrl(part['image_url']) : part['type'] === 'local_image' ? sourceOfUrl(part['path']) : null;
    if (source !== null) sources.push(source);
  }
  return sources.slice(0, THREAD_IMAGES_PER_MESSAGE_MAX);
}

/** The MIME type a file's name says, for the four types; else null. */
export function imageTypeOfPath(path: string): string | null {
  const ending = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  const byEnding: Readonly<Record<string, string>> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
  return byEnding[ending] ?? null;
}

/** The MIME type the bytes really are, from their first bytes, or null for none of the four. */
export function sniffImageType(data: Uint8Array): string | null {
  const starts = (bytes: readonly number[], at = 0): boolean => bytes.every((byte, index) => data[at + index] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts([0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return null;
}

/** A JPEG's size from its first frame header, or null when the bytes read do not reach it. */
function jpegSize(data: Buffer): { width: number; height: number } | null {
  let at = 2;
  while (at + 9 < data.length) {
    if (data[at] !== 0xff) return null;
    const marker = data[at + 1]!;
    // Fill bytes, and markers with no length.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) return { height: data.readUInt16BE(at + 5), width: data.readUInt16BE(at + 7) };
    at += 2 + data.readUInt16BE(at + 2);
  }
  return null;
}

/** An image's width and height from its first bytes, or null when they do not say. */
export function imageSize(data: Buffer): { width: number; height: number } | null {
  const type = sniffImageType(data);
  let size: { width: number; height: number } | null = null;
  if (type === 'image/png' && data.length >= 24) size = { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  else if (type === 'image/gif' && data.length >= 10) size = { width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
  else if (type === 'image/jpeg') size = jpegSize(data);
  else if (type === 'image/webp' && data.length >= 30) {
    const chunk = data.toString('ascii', 12, 16);
    if (chunk === 'VP8 ') size = { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
    else if (chunk === 'VP8L') {
      const [b0, b1, b2, b3] = [data[21]!, data[22]!, data[23]!, data[24]!];
      size = { width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0xf) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
    } else if (chunk === 'VP8X') size = { width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) };
  }
  return size !== null && size.width > 0 && size.height > 0 ? size : null;
}

/** How many bytes a base64 text holds. */
function base64Bytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

/** The first bytes of a file, or null when it is not a file that can be read. */
async function fileHead(path: string): Promise<{ size: number; head: Buffer } | null> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;
    const handle = await open(path, 'r');
    try {
      const head = Buffer.alloc(Math.min(HEAD_BYTES, info.size));
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      return { size: info.size, head: head.subarray(0, bytesRead) };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** What one image is, for the `--json` list: never its bytes. */
export async function describeImage(source: ImageSource): Promise<ThreadImage> {
  const ref = imageRef(source);
  if (source.kind === 'data') {
    // A whole number of base64 groups from the head: enough for any header.
    const head = Buffer.from(source.base64.slice(0, Math.ceil(HEAD_BYTES / 3) * 4), 'base64');
    const size = imageSize(head);
    return {
      ref,
      mediaType: sniffImageType(head) ?? source.mediaType,
      bytes: base64Bytes(source.base64),
      width: size?.width ?? null,
      height: size?.height ?? null,
    };
  }
  const file = await fileHead(source.path);
  const byName = imageTypeOfPath(source.path) ?? 'application/octet-stream';
  if (file === null) return { ref, mediaType: byName, bytes: null, width: null, height: null };
  const size = imageSize(file.head);
  return { ref, mediaType: sniffImageType(file.head) ?? byName, bytes: file.size, width: size?.width ?? null, height: size?.height ?? null };
}

/** Each image of a message described, in order. */
export async function describeImages(sources: readonly ImageSource[]): Promise<ThreadImage[]> {
  return Promise.all(sources.map(describeImage));
}

const MB = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MB`;

/**
 * One image's bytes, checked: at most {@link THREAD_IMAGE_MAX_BYTES}, and a PNG, JPEG,
 * GIF or WebP by its first bytes. A file is read only when it is one. Throws
 * {@link ThreadImageError} saying why not.
 */
export async function readImage(source: ImageSource): Promise<ThreadImageData> {
  let data: Buffer;
  if (source.kind === 'data') {
    if (base64Bytes(source.base64) > THREAD_IMAGE_MAX_BYTES) throw new ThreadImageError(`The image is over ${MB(THREAD_IMAGE_MAX_BYTES)}, too big to show.`);
    data = Buffer.from(source.base64, 'base64');
  } else {
    const file = await fileHead(source.path);
    if (file === null) throw new ThreadImageError('The image file is no longer on this computer.');
    if (file.size > THREAD_IMAGE_MAX_BYTES) throw new ThreadImageError(`The image is over ${MB(THREAD_IMAGE_MAX_BYTES)}, too big to show.`);
    if (sniffImageType(file.head) === null) throw new ThreadImageError('The image is not a PNG, JPEG, GIF or WebP, so Harbor cannot show it.');
    try {
      data = await readFile(source.path);
    } catch (err) {
      throw new ThreadImageError(`The image file could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (data.length > THREAD_IMAGE_MAX_BYTES) throw new ThreadImageError(`The image is over ${MB(THREAD_IMAGE_MAX_BYTES)}, too big to show.`);
  const mediaType = sniffImageType(data);
  if (mediaType === null) throw new ThreadImageError('The image is not a PNG, JPEG, GIF or WebP, so Harbor cannot show it.');
  return { ref: imageRef(source), mediaType, bytes: data.length, data: data.toString('base64') };
}
