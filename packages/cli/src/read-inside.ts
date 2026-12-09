// Reading a file someone else may control, such as one in a repo the person
// cloned, without following it out of its folder.
//
// The file is read only when its real path (every link followed) is inside the
// real path of `root`, it is a regular file, and it is at most `maxBytes`, and
// only as text when its bytes are UTF-8 with no NUL (`textOf`). A
// link to a private key elsewhere on the Mac, to `/dev/zero` or to a huge file
// is turned down before anything is read. Shared by the knowledge scanner and
// the MCP inventory's reads of a repo's own config files.

import { promises as fsp } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

export type InsideRead =
  | { readonly kind: 'ok'; readonly text: string; readonly real: string }
  /** Gone or unreadable. */
  | { readonly kind: 'missing' }
  /** Its real path leaves `root`. */
  | { readonly kind: 'outside' }
  /** A device, a pipe or a folder, not a regular file. */
  | { readonly kind: 'not-a-file' }
  /** Over `maxBytes`: never read, only its size taken. */
  | { readonly kind: 'too-big'; readonly bytes: number; readonly real: string }
  /** Holds a NUL byte or is not valid UTF-8: a binary file, or text in another encoding. */
  | { readonly kind: 'not-text'; readonly real: string }
  /** Turned down by the caller's own rule, with its reason. */
  | { readonly kind: 'refused'; readonly reason: string };

export async function realOf(path: string): Promise<string | null> {
  try {
    return await fsp.realpath(path);
  } catch {
    return null;
  }
}

export function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The bytes as UTF-8 text, or null when they are not text: a NUL byte, or bytes that
 * are not valid UTF-8. Decoding those with U+FFFD would hand on text that no longer
 * matches the file, so an edit built from it would corrupt the file. A BOM is kept.
 */
export function textOf(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export interface ReadInsideOptions {
  readonly maxBytes: number;
  /** A last say on the real path, before anything is read: a reason turns it down. */
  readonly refuse?: (real: string, realRoot: string) => string | null;
}

export async function readInside(path: string, root: string, options: ReadInsideOptions): Promise<InsideRead> {
  const [real, realRoot] = await Promise.all([realOf(path), realOf(root)]);
  if (real === null || realRoot === null) return { kind: 'missing' };
  if (!isInside(real, realRoot)) return { kind: 'outside' };
  const reason = options.refuse?.(real, realRoot) ?? null;
  if (reason !== null) return { kind: 'refused', reason };
  try {
    const info = await fsp.stat(real);
    if (!info.isFile()) return { kind: 'not-a-file' };
    if (info.size > options.maxBytes) return { kind: 'too-big', bytes: info.size, real };
    const text = textOf(await fsp.readFile(real));
    return text === null ? { kind: 'not-text', real } : { kind: 'ok', text, real };
  } catch {
    return { kind: 'missing' };
  }
}
