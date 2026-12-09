// Text the confirm sheet shows that came from a file or a server: paths, diff
// lines, skill names. A line break, a control character or a bidi override in
// it could make the sheet say something other than what is written (one file
// read as another, a fake line in the file list), so each is shown as itself.

/**
 * C0 and C1 controls, DEL, and the bidi marks: U+200E and U+200F, U+202A to
 * U+202E, U+2066 to U+2069. Checked by code point, since a regular expression
 * of control characters is what the linter rightly flags as a likely mistake.
 */
function isUnsafe(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

const NAMED: Readonly<Record<string, string>> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

function writtenOut(char: string): string {
  return NAMED[char] ?? `<U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`;
}

function escapeWith(text: string, keep: (char: string) => boolean): string {
  let out = '';
  for (const char of text) out += isUnsafe(char.codePointAt(0)!) && !keep(char) ? writtenOut(char) : char;
  return out;
}

/** `text` with every control and bidi character written out: `\n`, `<U+202E>`. */
export function visible(text: string): string {
  return escapeWith(text, () => false);
}

/**
 * The same, for one line of a diff: a tab is kept, since rules files indent with
 * tabs and a tab cannot move text onto another line or reverse it.
 */
export function visibleLine(line: string): string {
  return escapeWith(line, (char) => char === '\t');
}

/** True when `text` holds a control or bidi character. Such a path is never written. */
export function hasUnsafe(text: string): boolean {
  for (const char of text) if (isUnsafe(char.codePointAt(0)!)) return true;
  return false;
}
