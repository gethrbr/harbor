import type { IncomingMessage, ServerResponse } from 'node:http';

import type { ErrorRequestHandler } from 'express';

/**
 * A cap on how many entries a JSON request body may hold, counted on the raw
 * bytes before `JSON.parse` runs. Every array element and object key counts.
 *
 * zod builds one issue per failing array element with no limit
 * (GHSA-mrhx-c7xc-m3w5), and `/register` needs no login: 5 MB of bad
 * `redirect_uris` made 3 GB of issues. Parsing alone costs up to 87 MB for 5 MB
 * of `{}`, so the count runs first. A copy of the backend's
 * `lib/utils/json-entry-limit.ts`; change both.
 */
export const MAX_JSON_ENTRIES = 10_000;

/** `type` of the error the verify hook throws, so the caller can map it. */
export const JSON_ENTRY_LIMIT_ERROR = 'entity.too.many.entries';
export const JSON_CHARSET_ERROR = 'charset.not.utf8';

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const SPACE = 0x20;
const TAB = 0x09;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/**
 * The number of entries (array elements plus object keys) in a UTF-8 JSON
 * text, without parsing it. Stops and returns as soon as the count passes
 * `stopAbove`, so a hostile body costs no more than a legitimate one.
 *
 * Exact for valid JSON, except that a repeated key counts each time. For
 * invalid JSON it is a count of separators, and the parser rejects that body
 * anyway. Bytes of a multi-byte UTF-8 character are all 0x80 or above, so
 * they never look like structure.
 */
export function countJsonEntries(json: Uint8Array, stopAbove: number): number {
  let entries = 0;
  let inString = false;
  // Just past a `[` or `{`: the next byte that is not whitespace either closes
  // the container or starts its first entry.
  let awaitingFirst = false;

  for (let i = 0; i < json.length; i++) {
    const byte = json[i];
    if (inString) {
      if (byte === BACKSLASH) i++;
      else if (byte === QUOTE) inString = false;
      continue;
    }
    if (byte === SPACE || byte === TAB || byte === LINE_FEED || byte === CARRIAGE_RETURN) {
      continue;
    }
    if (awaitingFirst) {
      awaitingFirst = false;
      if (byte !== CLOSE_BRACKET && byte !== CLOSE_BRACE) {
        entries++;
        if (entries > stopAbove) return entries;
      }
    }
    if (byte === QUOTE) {
      inString = true;
    } else if (byte === OPEN_BRACKET || byte === OPEN_BRACE) {
      awaitingFirst = true;
    } else if (byte === COMMA) {
      entries++;
      if (entries > stopAbove) return entries;
    }
  }
  return entries;
}

/** An error body-parser passes on with this status and `type`. */
function bodyError(status: number, type: string, message: string): Error {
  return Object.assign(new Error(message), { status, type });
}

/**
 * body-parser `verify` hook for `express.json()`: it runs on the raw body,
 * before the parse. Refuses a body with more than MAX_JSON_ENTRIES entries
 * (413), and a body that is not UTF-8 (415), because the byte count only reads
 * UTF-8 and RFC 8259 section 8.1 requires UTF-8 between systems anyway.
 *
 * body-parser hands the thrown error to `next` with our `status` and `type`;
 * `jsonLimitErrorHandler` answers it.
 */
export function refuseOversizedJson(
  _req: IncomingMessage,
  _res: ServerResponse,
  body: Buffer,
  encoding: string,
): void {
  if (encoding !== 'utf-8') {
    throw bodyError(
      415,
      JSON_CHARSET_ERROR,
      `This request body is sent as ${encoding}. Send JSON as UTF-8.`,
    );
  }
  if (countJsonEntries(body, MAX_JSON_ENTRIES) > MAX_JSON_ENTRIES) {
    throw bodyError(
      413,
      JSON_ENTRY_LIMIT_ERROR,
      `This request body has more than ${MAX_JSON_ENTRIES.toLocaleString('en-US')} list items and keys in total, more than any Harbor endpoint takes. Send it in smaller parts.`,
    );
  }
}

/** True for an error `refuseOversizedJson` threw, as body-parser passes it on. */
export function isJsonLimitError(err: unknown): err is Error & { status: number; type: string } {
  if (!(err instanceof Error)) return false;
  const type = (err as { type?: unknown }).type;
  return type === JSON_ENTRY_LIMIT_ERROR || type === JSON_CHARSET_ERROR;
}

/**
 * Express error middleware, mounted right after `express.json()`: answers the
 * two refusals as JSON in this server's `{ error }` shape. Every other error
 * goes on unchanged.
 */
export const jsonLimitErrorHandler: ErrorRequestHandler = (err: unknown, _req, res, next) => {
  if (!isJsonLimitError(err)) {
    next(err);
    return;
  }
  res.status(err.status).json({ error: err.message });
};
