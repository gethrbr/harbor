import { MAX_SOURCE_CONTENT_CHARS } from '@/lib/constants/knowledge-source';
import {
  extractInChild,
  IsolatedExtractionError,
} from '@/lib/utils/isolated-extraction';
import {
  safeFetch,
  SsrfBlockedError,
  type SafeFetchResponse,
} from '@/lib/utils/ssrf-protection';
import { AppError } from '@/middleware/error-handler';
import { serviceRegistry } from '@/services/service-registry';

import type { HtmlText } from './html-to-text';

/**
 * Read one web address into the text a knowledge source is built from.
 *
 * Routed by what the server says it sent, not by the address: an HTML page goes
 * through `htmlToText`, a PDF through the same sandboxed parser an upload
 * uses, plain text and Markdown as they are. Before this, every response was
 * tag-stripped as if it were HTML, so a link to a PDF sent its raw bytes to the
 * model. HTML and PDF are both parsed in the extraction child, never here.
 */

/** Same ceiling as an upload (`knowledge-source.routes.ts`). */
export const MAX_PAGE_BYTES = 10 * 1024 * 1024;

/**
 * Below this, a page is a shell its scripts fill in after load: Harbor runs no
 * browser, so what it got is navigation and a loading line. Asking a model for
 * rules from that is how junk rules are made, so it is refused instead.
 */
const MIN_PAGE_TEXT_CHARS = 300;

const FETCH_TIMEOUT_MS = 15_000;

const USER_AGENT =
  'Mozilla/5.0 (compatible; HarborBot/1.0; +https://github.com/gethrbr/harbor)';

const PAGE_ACCEPT =
  'text/html,application/xhtml+xml,text/markdown,text/plain;q=0.9,application/pdf;q=0.8,*/*;q=0.5';

/**
 * A page Harbor cannot read and will not be able to read by trying again: a
 * 4xx, a private address, a type it has no reader for, too big, or no text.
 * The retry sweep must not pick these up (`recordExtractionFailure`), and the
 * dialog shows the message as it is, so every one says what to do instead.
 */
export class UnreadablePageError extends AppError {
  constructor(message: string) {
    super(message, 400);
    this.name = 'UnreadablePageError';
  }
}

interface WebResource {
  body: Buffer;
  /** Lowercased media type without parameters; '' when the server sent none. */
  mediaType: string;
  charset: string | null;
}

export interface WebPage {
  url: string;
  title: string | null;
  text: string;
  /** The text hit `MAX_SOURCE_CONTENT_CHARS` and was cut there. */
  truncated: boolean;
}

async function readCappedBody(
  response: SafeFetchResponse,
  maxBytes: number
): Promise<Buffer | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) return Buffer.from(await response.arrayBuffer());

  // Streamed with a running total: `response.text()` would hold however much
  // the server chose to send before anything could refuse it.
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * GET an address through `safeFetch` (every redirect hop re-vetted), with a
 * timeout and a byte cap. Throws {@link UnreadablePageError} for what retrying
 * cannot fix and a plain error for what it might (a 5xx, a dropped socket).
 */
export async function fetchWebResource(
  url: string,
  options: { accept: string; maxBytes: number }
): Promise<WebResource> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    let response: SafeFetchResponse;
    try {
      response = await safeFetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': USER_AGENT, Accept: options.accept },
      });
    } catch (error) {
      if (error instanceof SsrfBlockedError) {
        throw new UnreadablePageError('Private and local URLs are not allowed');
      }
      if (controller.signal.aborted) {
        throw new AppError(
          `${url} did not answer within ${FETCH_TIMEOUT_MS / 1000} seconds`,
          400
        );
      }
      throw error;
    }

    if (!response.ok) {
      await response.body?.cancel();
      const message = `${url} answered ${response.status}`;
      throw response.status >= 400 && response.status < 500
        ? new UnreadablePageError(message)
        : new AppError(message, 400);
    }

    const body = await readCappedBody(response, options.maxBytes);
    if (!body) {
      throw new UnreadablePageError(
        `${url} is larger than ${Math.round(options.maxBytes / 1024 / 1024)} MB`
      );
    }

    const contentType = (
      response.headers.get('content-type') ?? ''
    ).toLowerCase();
    const [mediaType, ...params] = contentType
      .split(';')
      .map((part) => part.trim());
    const charset =
      params
        .find((param) => param.startsWith('charset='))
        ?.slice('charset='.length)
        .replace(/"/g, '') ?? null;

    return { body, mediaType: mediaType ?? '', charset };
  } finally {
    clearTimeout(timeout);
  }
}

type PageKind = 'html' | 'text' | 'pdf' | 'unknown';

function kindOf(resource: WebResource): PageKind {
  switch (resource.mediaType) {
    case 'text/html':
    case 'application/xhtml+xml':
      return 'html';
    case 'application/pdf':
      return 'pdf';
    case 'text/plain':
    case 'text/markdown':
    case 'text/x-markdown':
      return 'text';
    case '':
    case 'application/octet-stream': {
      // No usable type: look at the bytes, the way a browser would.
      const head = resource.body.subarray(0, 1024).toString('latin1');
      if (head.startsWith('%PDF-')) return 'pdf';
      if (/<!doctype html|<html[\s>]/i.test(head)) return 'html';
      return head.includes('\u0000') ? 'unknown' : 'text';
    }
    default:
      return 'unknown';
  }
}

export function decodeBody(resource: WebResource): string {
  try {
    return new TextDecoder(resource.charset ?? 'utf-8').decode(resource.body);
  } catch {
    // An unknown charset label throws; UTF-8 is the right guess for the web.
    return new TextDecoder('utf-8').decode(resource.body);
  }
}

/**
 * The sandboxed child-process parser uploads use (`isolated-extraction.ts`).
 * A full extraction line throws `ExtractionBusyError`, a 429, and that passes
 * through untouched: it is a busy queue, not a bad page.
 */
async function readPdf(body: Buffer, workspaceId: string): Promise<string> {
  const result = await serviceRegistry
    .getTextExtractionService()
    .extractTextFromBuffer(body, 'application/pdf', 'page.pdf', workspaceId);
  if (!result.success || !result.text) {
    throw new UnreadablePageError(
      result.error ?? 'Could not read any text from this PDF'
    );
  }
  return result.text;
}

/**
 * A page's HTML as text, from the extraction child: a page that runs it past
 * its memory or its 20 s is refused for good, like a PDF it cannot read, and
 * the API process never pays for it. A full line (`ExtractionBusyError`)
 * passes through, as for a PDF.
 */
async function readHtml(html: string, workspaceId: string): Promise<HtmlText> {
  try {
    return await extractInChild('html', Buffer.from(html, 'utf8'), workspaceId);
  } catch (error) {
    if (!(error instanceof IsolatedExtractionError)) throw error;
    throw new UnreadablePageError(
      'This page is too large or complex for Harbor to read. Upload or paste its text instead.'
    );
  }
}

/**
 * Read `url` into text. `workspaceId` is only for the parsers' fair queue.
 */
export async function readWebPage(
  url: string,
  workspaceId: string
): Promise<WebPage> {
  const resource = await fetchWebResource(url, {
    accept: PAGE_ACCEPT,
    maxBytes: MAX_PAGE_BYTES,
  });

  let title: string | null = null;
  let text: string;

  switch (kindOf(resource)) {
    case 'html': {
      const page = await readHtml(decodeBody(resource), workspaceId);
      title = page.title;
      text = page.text;
      break;
    }
    case 'text':
      text = decodeBody(resource).trim();
      break;
    case 'pdf':
      text = (await readPdf(resource.body, workspaceId)).trim();
      break;
    default:
      throw new UnreadablePageError(
        `Harbor can't read ${resource.mediaType || 'this kind of'} content. Upload the file or paste its text instead.`
      );
  }

  if (text.length < MIN_PAGE_TEXT_CHARS) {
    throw new UnreadablePageError(
      "Harbor found almost no text on this page. It probably builds its text in the browser, which Harbor can't run. Upload or paste the text instead."
    );
  }

  const truncated = text.length > MAX_SOURCE_CONTENT_CHARS;
  return {
    url,
    title,
    text: truncated ? text.slice(0, MAX_SOURCE_CONTENT_CHARS) : text,
    truncated,
  };
}
