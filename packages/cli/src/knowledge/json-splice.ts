// Setting one key of a JSON settings file by editing only its own bytes.
//
// Reading the file with JSON.parse and writing JSON.stringify back would change
// what the person never asked to change: a number past 2^53 loses digits, keys
// that look like numbers move to the front, a 4-space or tab indent becomes 2.
// So the file is read once to find where each member sits, and only the bytes of
// `skillOverrides` or `enabledPlugins` (or of one key inside it) are replaced. Anything this reader
// does not follow exactly is refused, never guessed at.

/** A file this splice does not change: the reason, in plain words. */
export class SpliceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpliceError';
  }
}

interface Member {
  readonly key: string;
  /** Where the key's opening quote is. */
  readonly keyStart: number;
  readonly valueStart: number;
  /** One past the value's last character. */
  readonly valueEnd: number;
}

interface ObjectSpan {
  /** The `{`. */
  readonly open: number;
  /** The `}`. */
  readonly close: number;
  readonly members: readonly Member[];
}

/** A small reader over JSON text that records where members are. */
class Reader {
  private at = 0;

  constructor(private readonly text: string) {}

  private fail(): never {
    throw new SpliceError('is not plain JSON');
  }

  private space(): void {
    while (this.at < this.text.length && ' \t\n\r'.includes(this.text[this.at]!)) this.at += 1;
  }

  private string(): string {
    if (this.text[this.at] !== '"') this.fail();
    const start = this.at;
    this.at += 1;
    while (this.at < this.text.length && this.text[this.at] !== '"') this.at += this.text[this.at] === '\\' ? 2 : 1;
    if (this.at >= this.text.length) this.fail();
    this.at += 1;
    return JSON.parse(this.text.slice(start, this.at)) as string;
  }

  /** Skip one value; return the object span when it is an object. */
  value(): ObjectSpan | null {
    this.space();
    const char = this.text[this.at];
    if (char === '{') return this.object();
    if (char === '[') {
      this.at += 1;
      this.space();
      if (this.text[this.at] === ']') {
        this.at += 1;
        return null;
      }
      for (;;) {
        this.value();
        this.space();
        if (this.text[this.at] === ',') this.at += 1;
        else if (this.text[this.at] === ']') {
          this.at += 1;
          return null;
        } else this.fail();
      }
    }
    if (char === '"') {
      this.string();
      return null;
    }
    const literal = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(this.text.slice(this.at, this.at + 400));
    if (literal === null) this.fail();
    this.at += literal[0].length;
    return null;
  }

  private object(): ObjectSpan {
    const open = this.at;
    this.at += 1;
    const members: Member[] = [];
    this.space();
    if (this.text[this.at] === '}') {
      this.at += 1;
      return { open, close: this.at - 1, members };
    }
    for (;;) {
      this.space();
      const keyStart = this.at;
      const key = this.string();
      this.space();
      if (this.text[this.at] !== ':') this.fail();
      this.at += 1;
      this.space();
      const valueStart = this.at;
      this.value();
      members.push({ key, keyStart, valueStart, valueEnd: this.at });
      this.space();
      if (this.text[this.at] === ',') this.at += 1;
      else if (this.text[this.at] === '}') {
        this.at += 1;
        return { open, close: this.at - 1, members };
      } else this.fail();
    }
  }

  /** The whole text: one object and nothing after it but space. */
  root(): ObjectSpan {
    this.space();
    if (this.text[this.at] !== '{') throw new SpliceError('does not hold a JSON object');
    const span = this.object();
    this.space();
    if (this.at !== this.text.length) this.fail();
    return span;
  }

  /** The object that starts at `at`. */
  objectAt(at: number): ObjectSpan {
    this.at = at;
    return this.object();
  }
}

/** The spaces or tabs before `index` on its line. */

/** The file's own indent step: how far the root's first member is indented, else two spaces. */
function indentStep(text: string, root: ObjectSpan): string {
  const first = root.members[0];
  if (first === undefined) return '  ';
  const indent = lineIndent(text, first.keyStart);
  return indent === '' ? '  ' : indent;
}

function only(members: readonly Member[], key: string): Member | null {
  const found = members.filter((member) => member.key === key);
  if (found.length > 1) throw new SpliceError(`has "${key}" more than once`);
  return found[0] ?? null;
}

/** The spaces or tabs that start the line `index` is on. */
function lineIndent(text: string, index: number): string {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))![0];
}

/** `text` with member `index` of `span` removed, with the comma it leaves; `{}` when it was the only one. */
function removeMember(text: string, span: ObjectSpan, index: number): string {
  const { members } = span;
  if (members.length === 1) return `${text.slice(0, span.open)}{}${text.slice(span.close + 1)}`;
  if (index > 0) return text.slice(0, members[index - 1]!.valueEnd) + text.slice(members[index]!.valueEnd);
  return text.slice(0, members[0]!.keyStart) + text.slice(members[1]!.keyStart);
}

/** `text` with `entry` (a `"key": value`) added at the end of `span`; `child` indents it in an empty object. */
function addMember(text: string, span: ObjectSpan, entry: string, child: string): string {
  const last = span.members.at(-1);
  if (last === undefined) {
    return `${text.slice(0, span.open + 1)}\n${child}${entry}\n${lineIndent(text, span.open)}${text.slice(span.close)}`;
  }
  // An object written on one line stays on one line.
  const oneLine = !text.slice(span.open, span.close).includes('\n');
  const join = oneLine ? ', ' : `,\n${lineIndent(text, last.keyStart)}`;
  return text.slice(0, last.valueEnd) + join + entry + text.slice(last.valueEnd);
}

/**
 * `text` with `skillOverrides[skill]` set to `value`, or removed for null (and
 * `skillOverrides` with it when nothing is left in it). Every other byte stays.
 * Throws `SpliceError` for text it cannot change safely.
 */
export function spliceSkillOverride(text: string, skill: string, value: string | null): string {
  return spliceSetting(text, 'skillOverrides', skill, value);
}

/**
 * `text` with `field[key]` set to `value` (a JSON string or boolean), or removed
 * for null (and `field` with it when nothing is left in it). Every other byte
 * stays. Throws `SpliceError` for text it cannot change safely.
 */
export function spliceSetting(text: string, field: string, key: string, value: string | boolean | null): string {
  // A CRLF file is spliced as LF and written back CRLF: the lines added were bare
  // "\n", which left a CRLF settings file with mixed line endings. JSON holds no raw
  // line break inside a string, so every "\n" here is between tokens. A file that
  // already mixes both is left to the LF path, so no line Harbor did not touch changes.
  if (text.includes('\r\n') && !/(?:^|[^\r])\n/.test(text)) return spliceLf(text.replace(/\r\n/g, '\n'), field, key, value).replace(/\n/g, '\r\n');
  return spliceLf(text, field, key, value);
}

function spliceLf(text: string, field: string, key: string, value: string | boolean | null): string {
  const root = new Reader(text).root();
  const step = indentStep(text, root);
  const holder = only(root.members, field);
  const quotedKey = JSON.stringify(key);
  const quotedField = JSON.stringify(field);
  if (holder === null) {
    if (value === null) return text;
    const rootIndent = root.members[0] ? lineIndent(text, root.members[0].keyStart) || step : step;
    // A file written on one line gets its new key on that line too.
    const oneLine = root.members.length > 0 && !text.slice(root.open, root.close).includes('\n');
    const entry = oneLine
      ? `${quotedField}: { ${quotedKey}: ${JSON.stringify(value)} }`
      : `${quotedField}: {\n${rootIndent}${step}${quotedKey}: ${JSON.stringify(value)}\n${rootIndent}}`;
    return addMember(text, root, entry, rootIndent);
  }
  if (text[holder.valueStart] !== '{') throw new SpliceError(`has a ${quotedField} that is not an object`);
  const inner = new Reader(text).objectAt(holder.valueStart);
  const current = only(inner.members, key);
  if (current !== null) {
    if (value !== null) return text.slice(0, current.valueStart) + JSON.stringify(value) + text.slice(current.valueEnd);
    if (inner.members.length === 1) return removeMember(text, root, root.members.indexOf(holder));
    return removeMember(text, inner, inner.members.indexOf(current));
  }
  if (value === null) return text;
  const memberIndent = lineIndent(text, holder.keyStart) || step;
  return addMember(text, inner, `${quotedKey}: ${JSON.stringify(value)}`, `${memberIndent}${step}`);
}
