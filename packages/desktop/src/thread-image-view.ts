// The images a person put in a thread's messages, shown in the chat.
//
// `harbor thread <id> --json` lists each image by a ref, never its bytes. The page asks
// for one image by its thread and ref (`harbor:thread-image`); main answers only a ref
// the CLI listed for that thread (each `thread` answer is remembered here), runs
// `harbor thread <id> --image <ref> --json`, and checks what comes back: a PNG, JPEG,
// GIF or WebP by its first bytes, the type it says it is, at most 10 MB. The page gets
// a `data:` URL. No path ever crosses from the page, and main reads no file itself.

import type { ThreadDetail, ThreadImageReply, ThreadImageRequest } from './bridge.js';
import { isThreadId, type RunCli } from './harbor-cli.js';
import { IMAGE_TYPES, MAX_IMAGE_BYTES, sniffImageType } from './thread-attachments.js';

/** The threads whose image refs are kept: the most recently opened. */
const REMEMBERED_THREADS = 200;

/** How long one image may take to read. */
const IMAGE_TIMEOUT_MS = 30_000;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A ref as the CLI writes one: 32 hex digits. */
export const isImageRef = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);

/** The page's request, checked, or why it cannot be answered, in plain words. */
export function checkImageRequest(request: unknown): ThreadImageRequest | { error: string } {
  if (!isObject(request)) return { error: 'Harbor could not show this image: the page did not say which one.' };
  const { threadId, ref } = request;
  if (!isThreadId(threadId)) return { error: 'Harbor could not show this image: that is not a thread id.' };
  if (!isImageRef(ref)) return { error: 'Harbor could not show this image: that is not an image Harbor listed.' };
  return { threadId, ref };
}

/** The image refs each opened thread's messages hold, so only those are ever fetched. */
export class ThreadImageRefs {
  private readonly byThread = new Map<string, Set<string>>();

  /** Keep the refs a `thread` answer listed, for each session its messages came from. */
  remember(thread: ThreadDetail): void {
    for (const message of thread.messages) {
      for (const image of message.images ?? []) {
        const refs = this.byThread.get(image.threadId) ?? new Set<string>();
        refs.add(image.ref);
        // Newest last, so the oldest goes first when there are too many.
        this.byThread.delete(image.threadId);
        this.byThread.set(image.threadId, refs);
      }
    }
    while (this.byThread.size > REMEMBERED_THREADS) {
      const oldest = this.byThread.keys().next().value;
      if (oldest === undefined) break;
      this.byThread.delete(oldest);
    }
  }

  /** Whether the CLI listed this ref for this thread. */
  knows(threadId: string, ref: string): boolean {
    return this.byThread.get(threadId)?.has(ref) === true;
  }
}

/**
 * The image in `harbor thread <id> --image <ref> --json` output as a `data:` URL, or
 * why it cannot be shown: the ref must be the one asked for, the type one of the four,
 * the bytes that type by their first bytes, and at most 10 MB.
 */
export function imageReply(stdout: string, ref: string): ThreadImageReply {
  const unreadable: ThreadImageReply = {
    ok: false,
    error: 'Harbor could not show this image: the harbor command gave an answer the app does not understand. Run harbor update in your terminal, then try again.',
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return unreadable;
  }
  const image = isObject(parsed) && parsed['ok'] === true && isObject(parsed['image']) ? parsed['image'] : null;
  if (image === null || image['ref'] !== ref || typeof image['data'] !== 'string' || typeof image['mediaType'] !== 'string') return unreadable;
  const mediaType = image['mediaType'];
  if (!Object.hasOwn(IMAGE_TYPES, mediaType)) return { ok: false, error: 'Harbor shows PNG, JPEG, GIF and WebP images only.' };
  // Base64 is 4 characters for each 3 bytes: a longer text is over the cap before decoding.
  if (image['data'].length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) return { ok: false, error: 'The image is over 10 MB, too big to show.' };
  const bytes = Buffer.from(image['data'], 'base64');
  if (bytes.length === 0) return unreadable;
  if (bytes.length > MAX_IMAGE_BYTES) return { ok: false, error: 'The image is over 10 MB, too big to show.' };
  if (sniffImageType(bytes) !== mediaType) return { ok: false, error: 'Harbor could not show this image: its bytes are not the type it says.' };
  return { ok: true, dataUrl: `data:${mediaType};base64,${bytes.toString('base64')}` };
}

/** The last line the CLI printed to stderr, without its `harbor:` prefix. */
function lastLine(stderr: string, code: number): string {
  const lines = stderr
    .split('\n')
    .map((line) => line.replace(/^harbor:\s*/, '').trim())
    .filter((line) => line !== '');
  return lines.at(-1) ?? `it stopped with exit code ${code}`;
}

/** One image of a thread for the page, by a ref the CLI listed for that thread. Never throws. */
export async function readThreadImage(run: RunCli, refs: ThreadImageRefs, request: unknown): Promise<ThreadImageReply> {
  const checked = checkImageRequest(request);
  if ('error' in checked) return { ok: false, error: checked.error };
  if (!refs.knows(checked.threadId, checked.ref)) {
    return { ok: false, error: 'Harbor could not show this image: it is not one this thread listed. Open the thread again.' };
  }
  try {
    const result = await run(['thread', checked.threadId, '--image', checked.ref, '--json'], IMAGE_TIMEOUT_MS);
    if (result.code === 124) return { ok: false, error: 'Harbor could not show this image: reading it took too long.' };
    if (result.code !== 0) return { ok: false, error: lastLine(result.stderr, result.code) };
    return imageReply(result.stdout, checked.ref);
  } catch (err) {
    return { ok: false, error: `Harbor could not show this image: ${err instanceof Error ? err.message : String(err)}` };
  }
}
