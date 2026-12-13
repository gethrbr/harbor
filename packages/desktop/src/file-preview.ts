// A file an agent names in a reply, opened by its kind, and a look at an image one.
//
// "Open" (`openFileByKind`): an image, PDF, video or audio file opens in the
// system's own viewer (Preview, QuickTime). `shell.openPath` runs whatever a double
// click would, so it is used only for these extensions, on a plain file (never a
// link, never a folder: an app bundle is a folder), and the OS picks the viewer by
// the extension, so a program named `x.png` is never run. SVG is text that can hold
// script, so it opens in the code editor like any other file. A folder is shown in
// Finder. Everything else goes to the code editor (`open-in-editor.ts`).
//
// "Preview" (`readImagePreview`): the bytes of one image for a thumbnail, as a
// `data:` URL. Only a plain file with a PNG, JPEG, GIF or WebP extension, at most
// 8 MB, whose first bytes are that type. No other file is ever read for the page.

import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { extname, isAbsolute, normalize } from 'node:path';

import { openableFile, openableFolder, openFileInEditor, type EditorOpener } from './open-in-editor.js';
import { sniffImageType } from './thread-attachments.js';

/** How opening went: or why not, in plain words. */
export type OpenFileReply = { ok: true } | { ok: false; error: string };

/** A thumbnail's bytes; `unchanged` when the page already has this version. */
export type FileImageReply =
  | { ok: true; mtimeMs: number; dataUrl: string }
  | { ok: true; mtimeMs: number; unchanged: true }
  | { ok: false; error: string };

/** The largest image a thumbnail is read from. */
export const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;

/** The images a thumbnail is drawn from, by extension. Never SVG. */
export const PREVIEW_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/** Files the system's own viewer opens: images (not SVG), PDF, video and audio. */
export const VIEWER_EXTENSIONS: ReadonlySet<string> = new Set([
  ...Object.keys(PREVIEW_TYPES),
  '.heic',
  '.heif',
  '.tif',
  '.tiff',
  '.bmp',
  '.avif',
  '.pdf',
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.mkv',
  '.avi',
  '.mp3',
  '.m4a',
  '.wav',
  '.aac',
  '.flac',
  '.ogg',
  '.aif',
  '.aiff',
]);

/** What opening needs from the app, injected so tests run nothing. */
export interface FileOpener {
  /** The code editor, for any file that is not a viewer's. */
  readonly editor: EditorOpener;
  /** `shell.openPath`: resolves with an error line, or '' when it opened. */
  readonly openWithViewer: (path: string) => Promise<string>;
  /** Shows a file or folder in Finder (or the system's file manager). */
  readonly reveal: (path: string) => void;
}

/** Whether the system's viewer opens `path`, by its extension. */
export function opensInViewer(path: string): boolean {
  return VIEWER_EXTENSIONS.has(extname(path).toLowerCase());
}

/** Opens `path` by what it is: a viewer's file in the viewer, a folder in Finder, the rest in the editor. */
export async function openFileByKind(path: unknown, opener: FileOpener): Promise<OpenFileReply> {
  const folder = await openableFolder(path);
  if (folder !== null) {
    opener.reveal(folder);
    return { ok: true };
  }
  const file = await openableFile(path);
  if (file === null) return { ok: false, error: 'That file is not on this computer any more.' };
  if (!opensInViewer(file)) {
    const reply = await openFileInEditor(file, opener.editor);
    return reply.ok ? { ok: true } : reply;
  }
  const failed = await opener.openWithViewer(file);
  if (failed === '') return { ok: true };
  opener.reveal(file);
  return { ok: false, error: `It did not open (${failed}), so the file is shown in its folder.` };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const MISSING: FileImageReply = { ok: false, error: 'That image is not on this computer.' };

/**
 * One image's bytes for a thumbnail, as a `data:` URL, or why not. `request` is
 * `{ path, mtimeMs? }`: a whole, tidy path to a plain file with an image extension;
 * with the `mtimeMs` the page already has, an unchanged file is not read again.
 * Never throws.
 */
export async function readImagePreview(request: unknown): Promise<FileImageReply> {
  if (!isObject(request)) return { ok: false, error: 'The page did not say which image.' };
  const { path, mtimeMs } = request;
  if (typeof path !== 'string' || path === '' || !isAbsolute(path) || normalize(path) !== path) {
    return { ok: false, error: 'That is not a whole path.' };
  }
  const type = PREVIEW_TYPES[extname(path).toLowerCase()];
  if (type === undefined) return { ok: false, error: 'Harbor previews PNG, JPEG, GIF and WebP images only.' };
  try {
    // A link, a folder or a pipe is never opened: a pipe would wait for a writer.
    if (!(await lstat(path)).isFile()) return MISSING;
  } catch {
    return MISSING;
  }
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return MISSING;
  }
  try {
    // Checked again on the open file, so a swap after `lstat` is caught.
    const info = await handle.stat();
    if (!info.isFile()) return MISSING;
    if (info.size > MAX_PREVIEW_BYTES) return { ok: false, error: 'The image is over 8 MB, too big to preview.' };
    if (info.size === 0) return { ok: false, error: 'The image file is empty.' };
    if (mtimeMs === info.mtimeMs) return { ok: true, mtimeMs: info.mtimeMs, unchanged: true };
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(bytes, 0, info.size, 0);
    const read = bytes.subarray(0, bytesRead);
    if (sniffImageType(read) !== type) return { ok: false, error: 'Its bytes are not the image its name says.' };
    return { ok: true, mtimeMs: info.mtimeMs, dataUrl: `data:${type};base64,${read.toString('base64')}` };
  } catch (err) {
    return { ok: false, error: `Harbor could not read the image: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    await handle.close();
  }
}

/**
 * Why a text file could not be shown, as a word the page turns into its own line:
 * `missing` (not there, or not a plain file), `too-big`, `binary`, `bad-path`, `unreadable`.
 */
export type TextFileProblem = 'missing' | 'too-big' | 'binary' | 'bad-path' | 'unreadable';

/** A text file's words; `unchanged` when the page already has this version. */
export type TextFileReply =
  | { ok: true; mtimeMs: number; text: string; size: number }
  | { ok: true; mtimeMs: number; unchanged: true }
  | { ok: false; problem: TextFileProblem; error: string };

/** The largest file the in-app file view reads. */
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
/** How far in a NUL byte marks a file as binary, as git reads it. */
export const BINARY_SNIFF_BYTES = 8 * 1024;

const TEXT_MISSING: TextFileReply = { ok: false, problem: 'missing', error: 'That file is not on this computer any more.' };

/**
 * One text file's words for the in-app file view, or why not. `request` is
 * `{ path, mtimeMs? }`: a whole, tidy path to a plain file (never a link, a folder
 * or a pipe), of at most 2 MB, with no NUL byte in its first 8 KB. With the
 * `mtimeMs` the page already has, an unchanged file is not read again. Opened with
 * O_NOFOLLOW and checked again on the open file. Never throws.
 */
export async function readTextFile(request: unknown): Promise<TextFileReply> {
  if (!isObject(request)) return { ok: false, problem: 'bad-path', error: 'The page did not say which file.' };
  const { path, mtimeMs } = request;
  if (typeof path !== 'string' || path === '' || !isAbsolute(path) || normalize(path) !== path) {
    return { ok: false, problem: 'bad-path', error: 'That is not a whole path.' };
  }
  try {
    if (!(await lstat(path)).isFile()) return TEXT_MISSING;
  } catch {
    return TEXT_MISSING;
  }
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return TEXT_MISSING;
  }
  try {
    // Checked again on the open file, so a swap after `lstat` is caught.
    const info = await handle.stat();
    if (!info.isFile()) return TEXT_MISSING;
    if (info.size > MAX_TEXT_BYTES) {
      return { ok: false, problem: 'too-big', error: 'The file is over 2 MB, too big to show here.' };
    }
    if (typeof mtimeMs === 'number' && mtimeMs === info.mtimeMs) {
      return { ok: true, mtimeMs: info.mtimeMs, unchanged: true };
    }
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(bytes, 0, info.size, 0);
    const read = bytes.subarray(0, bytesRead);
    if (read.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      return { ok: false, problem: 'binary', error: 'The file is not text.' };
    }
    return { ok: true, mtimeMs: info.mtimeMs, text: read.toString('utf8'), size: bytesRead };
  } catch (err) {
    return {
      ok: false,
      problem: 'unreadable',
      error: `Harbor could not read the file: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    await handle.close();
  }
}
