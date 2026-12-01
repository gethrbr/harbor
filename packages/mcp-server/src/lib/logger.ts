import { inspect } from 'node:util';

const PREFIX = '[MCP Server]';

/**
 * The token a log metric filter matches on. This logger writes plain text, and
 * stdout and stderr are merged into one stream, so without this word in the
 * line no error is alarmable. Rename it here and in the filter together.
 */
export const ERROR_TOKEN = 'ERROR';

/**
 * Makes an argument safe to put in a plain-text line: control characters (newlines, ESC,
 * C1, the Unicode line separators) become visible `\uXXXX` escapes, and the prefix is defanged.
 *
 * Callers log text they did not write. `/register` takes an OAuth client's `client_name` from
 * anyone, unauthenticated, and the registration line logs it: a name holding `[MCP Server] ERROR`
 * tripped the error alarm on an info line, and a newline in it wrote a second, forged line into
 * the stream. Only the logger writes the prefix and the token,
 * so only the logger can page.
 */
function neutralise(arg: unknown): unknown {
  // An Error's message and an object's fields carry outside text as often as a
  // string does, and the console prints them across lines. Each becomes one
  // line of text first: the stack for an Error, `inspect` for an object.
  if (arg instanceof Error) return neutralise(arg.stack ?? `${arg.name}: ${arg.message}`);
  if (typeof arg === 'object' && arg !== null) {
    return neutralise(inspect(arg, { depth: 4, breakLength: Infinity }));
  }
  if (typeof arg !== 'string') return arg;
  let out = '';
  for (const ch of arg) {
    const code = ch.codePointAt(0) ?? 0;
    const control = code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
    out += control ? `\\u${code.toString(16).padStart(4, '0')}` : ch;
  }
  return out.split(PREFIX).join('[MCP-Server]');
}

const line = (args: unknown[]): unknown[] => args.map(neutralise);

export const logger = {
  info: (...args: unknown[]) => console.log(PREFIX, ...line(args)),
  warn: (...args: unknown[]) => console.warn(PREFIX, 'WARN', ...line(args)),
  error: (...args: unknown[]) => console.error(PREFIX, ERROR_TOKEN, ...line(args)),
  debug: (...args: unknown[]) => {
    if (process.env.NODE_ENV === 'development') {
      console.debug(PREFIX, ...line(args));
    }
  },
};
