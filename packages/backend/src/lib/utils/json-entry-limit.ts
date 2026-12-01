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
export function refuseOversizedJson(
  _req: IncomingMessage,
  _res: ServerResponse,
  body: Buffer,
  encoding: string
): void {
  if (encoding !== 'utf-8') {
    throw bodyError(
      415,
      JSON_CHARSET_ERROR,
      `This request body is sent as ${encoding}. Send JSON as UTF-8.`
    );
  }
  if (countJsonEntries(body, MAX_JSON_ENTRIES) > MAX_JSON_ENTRIES) {
    throw bodyError(
      413,
      JSON_ENTRY_LIMIT_ERROR,
      `This request body has more than ${MAX_JSON_ENTRIES.toLocaleString('en-US')} list items and keys in total, more than any Harbor endpoint takes. Send it in smaller parts.`
    );
  }
}

/** True for an error `refuseOversizedJson` threw, as body-parser passes it on. */
export function isJsonLimitError(
  err: unknown
): err is Error & { status: number; type: string } {
  if (!(err instanceof Error)) return false;
  const type = (err as { type?: unknown }).type;
  return type === JSON_ENTRY_LIMIT_ERROR || type === JSON_CHARSET_ERROR;
}
