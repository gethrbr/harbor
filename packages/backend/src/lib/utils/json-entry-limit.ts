import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * A cap on how many entries a JSON request body may hold, checked on the raw
 * bytes before `JSON.parse` runs.
 *
 * What this stops. zod 3 builds one issue object for every array
 * element or record value that fails, with no limit, and it keeps checking
 * elements after a `.max()` has already failed (GHSA-mrhx-c7xc-m3w5). A 5 MB
 * body holds 2.6 million array elements: one request against
 * `spaceIdsSchema` made 689 MB of issues, and the backend runs with a 512 MB
 * heap. Parsing alone costs up to 87 MB for 5 MB of `{}`, which is why the
 * count runs on the bytes, before the parse, and not on `req.body` after it.
 *
 * What counts. Every array element and every object key, at any depth.
 * No request schema makes more than 6 issues for one entry
 * (`syncReportSchema.files` given `{}`), so a body can cost at most about
 * 6 × MAX_JSON_ENTRIES issues.
 *
 * The MCP server has its own copy (`packages/mcp-server/src/lib/
 * json-entry-limit.ts`): it depends on no other workspace package. Change both.
 */
export const MAX_JSON_ENTRIES = 10_000;

/**
 * Routes that keep body-parser's plain 5 MB limit with no entry count, as
 * `METHOD /full/path`. A route may be listed only when no zod schema reads its
 * body: the count is what keeps zod's issue list bounded, and a listed route is
 * back to the 5 MB cap alone.
 */
export const ENTRY_LIMIT_EXEMPT_ROUTES: ReadonlySet<string> = new Set([
  // The CLI's session report. A CLI may send `subagentServed` with no cap:
  // one serve per subagent since the last report that landed, up to
  // about 103 entries each, so past about 86 subagents the body passes 10,000.
  // A refused report is resent unchanged at every turn end, so the limit would
  // stop that session's reports for good. `postSessionReport` reads every field
  // by hand (`parseSubagentServed` keeps the first 20); json-entry-limit.test.ts
  // fails if zod is imported on that path.
  'POST /v1/context/session-report',
]);

/** False for a route in ENTRY_LIMIT_EXEMPT_ROUTES. `path` is `req.path`. */
export function entryLimitApplies(method: string, path: string): boolean {
  return !ENTRY_LIMIT_EXEMPT_ROUTES.has(`${method.toUpperCase()} ${path}`);
}

/** The byte cap and entry cap of one JSON body. */
export interface JsonLimits {
  bytes: string;
  entries: number;
}

export const DEFAULT_JSON_LIMITS: JsonLimits = {
  bytes: '5mb',
  entries: MAX_JSON_ENTRIES,
};

/**
 * Routes with bigger caps than DEFAULT_JSON_LIMITS, as `METHOD /full/path`.
 * Still counted, so zod's issue list stays bounded (see the test in
 * `json-entry-limit.test.ts` for what the worst body costs).
 */
export const ROUTE_JSON_LIMITS: ReadonlyMap<string, JsonLimits> = new Map([
  // The knowledge manager's snapshot: every rule found on a Mac, about 14
  // entries each, plus the runs of forbidden commands. A Mac with a few
  // thousand rules is normal, and the 10,000 cap refused one past about 700.
  // Sized for about 25,000 rules. The bytes also carry each rules and memory
  // file's full text: a real Mac's snapshot is about 6 MB.
  ['POST /v1/knowledge/snapshot', { bytes: '25mb', entries: 400_000 }],
]);

/** What the person sent too much of, by route: a scan, or any other request. */
const TOO_BIG_SUBJECT: ReadonlyMap<string, string> = new Map([
  ['POST /v1/knowledge/snapshot', 'This scan'],
]);

/** "6.2 MB", "25 MB". */
function megabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 || Number.isInteger(mb) ? Math.round(mb) : mb.toFixed(1)} MB`;
}

/**
 * The 413 message for a body over the route's byte cap, in plain words:
 * "This scan is too big to send (31 MB, the limit is 25 MB)."
 */
export function tooBigMessage(
  method: string,
  path: string,
  bytes: number | undefined
): string {
  const key = `${method.toUpperCase()} ${path}`;
  const subject = TOO_BIG_SUBJECT.get(key) ?? 'This request';
  const limit = megabytes(parseBytes(jsonLimitsFor(method, path).bytes));
  const size = bytes !== undefined ? `${megabytes(bytes)}, ` : '';
  return `${subject} is too big to send (${size}the limit is ${limit}).`;
}

/** "25mb" as bytes. Only the units the caps above use. */
function parseBytes(limit: string): number {
  const match = /^(\d+)(kb|mb)$/i.exec(limit.trim());
  if (!match) return Number(limit);
  return (
    Number(match[1]) * (match[2]!.toLowerCase() === 'mb' ? 1024 * 1024 : 1024)
  );
}

/** True for body-parser's error for a body over its byte cap. */
export function isBodyTooLargeError(
  err: unknown
): err is Error & { status: number; length?: number } {
  return (
    err instanceof Error &&
    (err as { type?: unknown }).type === 'entity.too.large'
  );
}

/** The caps for one request. `path` is `req.path`. */
export function jsonLimitsFor(method: string, path: string): JsonLimits {
  return (
    ROUTE_JSON_LIMITS.get(`${method.toUpperCase()} ${path}`) ??
    DEFAULT_JSON_LIMITS
  );
}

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
    if (
      byte === SPACE ||
      byte === TAB ||
      byte === LINE_FEED ||
      byte === CARRIAGE_RETURN
    ) {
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
 * the caller turns it into a response (see `setupBodyParsing`).
 */
export const refuseOversizedJson = refuseJsonOver(MAX_JSON_ENTRIES);

/** The `verify` hook above with a cap of `maxEntries` (see ROUTE_JSON_LIMITS). */
export function refuseJsonOver(
  maxEntries: number
): (
  req: IncomingMessage,
  res: ServerResponse,
  body: Buffer,
  encoding: string
) => void {
  return (_req, _res, body, encoding) => {
    if (encoding !== 'utf-8') {
      throw bodyError(
        415,
        JSON_CHARSET_ERROR,
        `This request body is sent as ${encoding}. Send JSON as UTF-8.`
      );
    }
    if (countJsonEntries(body, maxEntries) > maxEntries) {
      throw bodyError(
        413,
        JSON_ENTRY_LIMIT_ERROR,
        `This request body has more than ${maxEntries.toLocaleString('en-US')} list items and keys in total, more than this endpoint takes. Send it in smaller parts.`
      );
    }
  };
}

/** True for an error `refuseOversizedJson` threw, as body-parser passes it on. */
export function isJsonLimitError(
  err: unknown
): err is Error & { status: number; type: string } {
  if (!(err instanceof Error)) return false;
  const type = (err as { type?: unknown }).type;
  return type === JSON_ENTRY_LIMIT_ERROR || type === JSON_CHARSET_ERROR;
}
