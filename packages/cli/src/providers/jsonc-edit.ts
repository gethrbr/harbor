// Setting and removing one member of a JSONC file by editing only its bytes.
//
// OpenCode's config is JSONC (`opencode.jsonc`, and `opencode.json` read the same
// way): comments and trailing commas are allowed and common. Parsing it and writing
// `JSON.stringify` back would delete every comment the person wrote, so this reads
// the file once to learn where each member sits, then splices in or cuts out the
// one member Harbor owns. Everything else, comments included, stays byte for byte.

/** A file this editor will not change: the reason, in plain words. */
export class JsoncEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JsoncEditError';
  }
}

interface Member {
  readonly key: string;
  /** The key's opening quote. */
  readonly keyStart: number;
  readonly valueStart: number;
  /** One past the value's last character. */
  readonly valueEnd: number;
  /** The comma after the value, or null for a last member with none. */
  readonly comma: number | null;
  /** The value, when it is an object. */
  readonly object: ObjectSpan | null;
}

interface ObjectSpan {
  /** The `{`. */
  readonly open: number;
  /** The `}`. */
  readonly close: number;
  readonly members: readonly Member[];
}

class Reader {
  private at = 0;

  constructor(private readonly text: string) {}

  /** The root object. Throws `JsoncEditError` on anything that is not one. */
  root(): ObjectSpan {
    this.skip();
    if (this.text[this.at] !== '{') throw new JsoncEditError('the file is not a JSON object');
    const span = this.object();
    this.skip();
    if (this.at < this.text.length) throw new JsoncEditError(`unexpected text at character ${this.at + 1}`);
    return span;
  }

  /** Whitespace and comments. */
  private skip(): void {
    const text = this.text;
    while (this.at < text.length) {
      const ch = text[this.at]!;
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\uFEFF') {
        this.at += 1;
      } else if (ch === '/' && text[this.at + 1] === '/') {
        while (this.at < text.length && text[this.at] !== '\n') this.at += 1;
      } else if (ch === '/' && text[this.at + 1] === '*') {
        const end = text.indexOf('*/', this.at + 2);
        if (end < 0) throw new JsoncEditError('a /* comment is never closed');
        this.at = end + 2;
      } else {
        return;
      }
    }
  }

  private object(): ObjectSpan {
    const open = this.at;
    this.at += 1;
    const members: Member[] = [];
    for (;;) {
      this.skip();
      const ch = this.text[this.at];
      if (ch === undefined) throw new JsoncEditError('an object is never closed');
      if (ch === '}') {
        const close = this.at;
        this.at += 1;
        return { open, close, members };
      }
      if (ch !== '"') throw new JsoncEditError(`expected a key at character ${this.at + 1}`);
      const keyStart = this.at;
      const keyEnd = this.string();
      const key = JSON.parse(this.text.slice(keyStart, keyEnd)) as string;
      this.at = keyEnd;
      this.skip();
      if (this.text[this.at] !== ':') throw new JsoncEditError(`expected ":" at character ${this.at + 1}`);
      this.at += 1;
      this.skip();
      const valueStart = this.at;
      const object = this.text[this.at] === '{' ? this.object() : null;
      if (object === null) this.value();
      const valueEnd = this.at;
      this.skip();
      let comma: number | null = null;
      if (this.text[this.at] === ',') {
        comma = this.at;
        this.at += 1;
      } else if (this.text[this.at] !== '}') {
        throw new JsoncEditError(`expected "," or "}" at character ${this.at + 1}`);
      }
      members.push({ key, keyStart, valueStart, valueEnd, comma, object });
    }
  }

  /** Any value but an object (which `object` reads), leaving `at` one past it. */
  private value(): void {
    const ch = this.text[this.at];
    if (ch === '"') {
      this.at = this.string();
      return;
    }
    if (ch === '[') {
      this.at += 1;
      for (;;) {
        this.skip();
        const next = this.text[this.at];
        if (next === undefined) throw new JsoncEditError('an array is never closed');
        if (next === ']') {
          this.at += 1;
          return;
        }
        if (next === '{') this.object();
        else this.value();
        this.skip();
        if (this.text[this.at] === ',') this.at += 1;
      }
    }
    const match = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(this.text.slice(this.at, this.at + 64));
    if (match === null) throw new JsoncEditError(`unexpected value at character ${this.at + 1}`);
    this.at += match[0].length;
  }

  /** Reads a string starting at `at`; returns one past its closing quote. */
  private string(): number {
    let i = this.at + 1;
    while (i < this.text.length) {
      const c = this.text[i]!;
      if (c === '\\') i += 2;
      else if (c === '"') return i + 1;
      else if (c === '\n') break;
      else i += 1;
    }
    throw new JsoncEditError('a string is never closed');
  }
}

/** The object at `path` under the root, or null when a step is missing or not an object. */
function objectAt(root: ObjectSpan, path: readonly string[]): ObjectSpan | null {
  let here: ObjectSpan = root;
  for (const key of path) {
    const member = lastMember(here, key);
    if (member === undefined || member.object === null) return null;
    here = member.object;
  }
  return here;
}

/** The member a reader of the file sees: the last one of that key, as `JSON.parse` keeps. */
function lastMember(object: ObjectSpan, key: string): Member | undefined {
  return [...object.members].reverse().find((member) => member.key === key);
}

/** The whitespace a line starts with, for the line holding `at`. */
function indentOf(text: string, at: number): string {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))![0];
}

/** One indent step, learned from the file: its first indented line, else two spaces. */
function stepOf(text: string): string {
  const match = /\n([ \t]+)\S/.exec(text);
  return match?.[1] ?? '  ';
}

/** A value as JSON, its later lines indented to sit under `indent`. */
function render(value: unknown, indent: string, step: string): string {
  return JSON.stringify(value, null, step).split('\n').join(`\n${indent}`);
}

/**
 * The text with `path.key` set to `value`. Objects on the way are created when
 * missing; a step that is there but is not an object is refused.
 */
export function setMember(text: string, path: readonly string[], key: string, value: unknown): string {
  if (text.trim() === '') {
    let nested: unknown = { [key]: value };
    for (const step of [...path].reverse()) nested = { [step]: nested };
    return `${JSON.stringify(nested, null, 2)}\n`;
  }
  const step = stepOf(text);
  const root = new Reader(text).root();
  // The deepest object on the path that exists, and the keys still to create under it.
  let here = root;
  let depth = 0;
  for (; depth < path.length; depth += 1) {
    const member = lastMember(here, path[depth]!);
    if (member === undefined) break;
    if (member.object === null) {
      throw new JsoncEditError(`"${path.slice(0, depth + 1).join('.')}" is not an object`);
    }
    here = member.object;
  }
  // What goes in: `key: value`, wrapped in the objects still missing, innermost first.
  const missing = path.slice(depth);
  let nested: unknown = { [key]: value };
  for (const name of [...missing].reverse()) nested = { [name]: nested };
  const [insertKey, insertValue] = Object.entries(nested as Record<string, unknown>)[0]!;

  const existing = missing.length === 0 ? lastMember(here, key) : undefined;
  if (existing !== undefined) {
    const indent = indentOf(text, existing.keyStart);
    return text.slice(0, existing.valueStart) + render(value, indent, step) + text.slice(existing.valueEnd);
  }
  return insertMember(text, here, insertKey, insertValue, step);
}

function insertMember(text: string, object: ObjectSpan, key: string, value: unknown, step: string): string {
  const last = object.members[object.members.length - 1];
  if (last === undefined) {
    const outer = indentOf(text, object.open);
    const inner = outer + step;
    const member = `\n${inner}${JSON.stringify(key)}: ${render(value, inner, step)}`;
    const between = text.slice(object.open + 1, object.close);
    if (between.trim() === '') {
      return `${text.slice(0, object.open + 1)}${member}\n${outer}${text.slice(object.close)}`;
    }
    // Only comments between the braces: they stay, after the new member.
    return text.slice(0, object.open + 1) + member + text.slice(object.open + 1);
  }
  const indent = indentOf(text, last.keyStart);
  const member = `${JSON.stringify(key)}: ${render(value, indent, step)}`;
  if (last.comma !== null) {
    // A trailing comma is already there: the new member goes after it, with its own.
    return `${text.slice(0, last.comma + 1)}\n${indent}${member},${text.slice(last.comma + 1)}`;
  }
  return `${text.slice(0, last.valueEnd)},\n${indent}${member}${text.slice(last.valueEnd)}`;
}

/** The text with every `path.key` member removed. Unchanged when there is none. */
export function removeMember(text: string, path: readonly string[], key: string): string {
  if (text.trim() === '') return text;
  let out = text;
  // One at a time, re-reading after each cut, so offsets are always fresh.
  for (;;) {
    const root = new Reader(out).root();
    const object = objectAt(root, path);
    if (object === null) return out;
    const index = object.members.findIndex((member) => member.key === key);
    if (index < 0) return out;
    out = cut(out, object, index);
  }
}

/**
 * The text with `path.key` removed when it is an object holding nothing at all: no
 * member and no comment (only whitespace between its braces). Unchanged otherwise. So an
 * object Harbor made to hold its one entry goes with that entry, and one the person
 * wrote a note in stays.
 */
export function removeEmptyObject(text: string, path: readonly string[], key: string): string {
  if (text.trim() === '') return text;
  const parent = objectAt(new Reader(text).root(), path);
  if (parent === null) return text;
  const index = parent.members.findIndex((member) => member.key === key);
  const span = parent.members[index]?.object ?? null;
  if (span === null || span.members.length > 0) return text;
  if (text.slice(span.open + 1, span.close).trim() !== '') return text;
  return cut(text, parent, index);
}

function cut(text: string, object: ObjectSpan, index: number): string {
  const member = object.members[index]!;
  const lineStart = text.lastIndexOf('\n', member.keyStart - 1) + 1;
  const ownLine = text.slice(lineStart, member.keyStart).trim() === '';
  if (member.comma !== null) {
    // `"key": value,` and the rest of its line when nothing else is on it.
    let end = member.comma + 1;
    const rest = /^[ \t]*\r?\n/.exec(text.slice(end));
    if (ownLine && rest !== null) end += rest[0].length;
    return text.slice(0, ownLine ? lineStart : member.keyStart) + text.slice(end);
  }
  const previous = object.members[index - 1];
  if (previous !== undefined && previous.comma !== null) {
    // The last member: the comma before it goes with it.
    return text.slice(0, previous.comma) + text.slice(member.valueEnd);
  }
  // The only member.
  return text.slice(0, ownLine ? lineStart : member.keyStart) + text.slice(member.valueEnd).replace(/^[ \t]*\r?\n/, '');
}

/** The file as a plain value, comments and trailing commas allowed. Throws `JsoncEditError`. */
export function parseJsonc(text: string): Record<string, unknown> {
  new Reader(text).root();
  // A leading UTF-8 BOM: the Reader skips it, `JSON.parse` does not. Without this a
  // config saved with one (Windows editors do) read as no config, so uninstall
  // found no Harbor entry and left it, bearer token and all, in the file.
  return JSON.parse(plainJson(text.replace(/^\uFEFF/, ''))) as Record<string, unknown>;
}

/** The text with comments blanked and trailing commas dropped, strings left alone. */
function plainJson(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      i += 1;
      out += text.slice(start, i);
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      out += text.slice(i, end + 2).replace(/[^\n]/g, ' ');
      i = end + 2;
    } else if (ch === ',' && closesNext(text, i + 1)) {
      // A trailing comma: JSONC allows it, JSON.parse does not.
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/**
 * True when the next thing after `from`, past whitespace and comments, closes an object or
 * array. A plain scan, linear in the text it skips: a regex here was open to catastrophic
 * backtracking on many unclosed `/*` (CodeQL js/redos).
 */
function closesNext(text: string, from: number): boolean {
  let at = from;
  while (at < text.length) {
    const ch = text[at]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      at += 1;
    } else if (ch === '/' && text[at + 1] === '/') {
      const end = text.indexOf('\n', at + 2);
      if (end === -1) return false;
      at = end + 1;
    } else if (ch === '/' && text[at + 1] === '*') {
      const end = text.indexOf('*/', at + 2);
      if (end === -1) return false;
      at = end + 2;
    } else {
      return ch === '}' || ch === ']';
    }
  }
  return false;
}
