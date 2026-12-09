// The settings in Codex's `config.toml` that change what Codex loads, read
// without a TOML parser (the CLI has none; see `providers/codex-trust.ts`).
//
// Only plain shapes are read: top-level keys, a `[features]` table or a dotted
// `features.x` key, booleans and arrays of strings. Anything the reader cannot
// follow reads as Codex's default.

import { join } from 'node:path';

import { readInside } from '../read-inside.js';

export interface CodexSettings {
  /** `[features] memories`: Codex loads its memory only when this is on. Off by default. */
  readonly memories: boolean;
  /**
   * `project_doc_fallback_filenames`: in each folder, the names Codex reads when there is
   * no AGENTS.override.md or AGENTS.md, in this order. Empty by default.
   */
  readonly fallbackNames: readonly string[];
  /**
   * `project_doc_max_bytes`: how many bytes of AGENTS.md text Codex reads in one project,
   * the files from the repo root down to the working folder together; the rest is cut.
   * 32768 by default: `project_doc_max_bytes = 32768` in codex-rs/config/defaults.toml,
   * applied in `read_agents_md` (codex-rs/core/src/agents_md.rs,
   * https://github.com/openai/codex/blob/main/codex-rs/core/src/agents_md.rs). Measured
   * with `codex debug prompt-input` (Codex CLI 0.172.0, scratch CODEX_HOME): a 40,233-byte
   * AGENTS.md stopped inside the line holding byte 32,768. 0 means Codex reads none.
   */
  readonly docMaxBytes: number;
}

/** Codex's own default for `project_doc_max_bytes`. */
export const CODEX_DOC_MAX_BYTES = 32_768;

export const CODEX_DEFAULTS: CodexSettings = { memories: false, fallbackNames: [], docMaxBytes: CODEX_DOC_MAX_BYTES };
const DEFAULTS = CODEX_DEFAULTS;

/** A line without its `#` comment, outside quotes. */
function withoutComment(line: string): string {
  let quote: string | null = null;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at];
    if (quote !== null) {
      if (char === '\\' && quote === '"') at += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '#') {
      return line.slice(0, at);
    }
  }
  return line;
}

/** Each `key = value` of the file with its full dotted name (`features.memories`), in file order. */
export function tomlEntries(text: string): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  let table = '';
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (let at = 0; at < lines.length; at += 1) {
    const line = withoutComment(lines[at] ?? '').trim();
    if (line === '') continue;
    const header = /^\[\s*([^[\]]+?)\s*\]$/.exec(line);
    if (header !== null) {
      table = (header[1] ?? '').replace(/\s*\.\s*/g, '.');
      continue;
    }
    if (line.startsWith('[[')) {
      table = '\0';
      continue;
    }
    const entry = /^([A-Za-z0-9_.\-\s"']+?)\s*=\s*(.*)$/.exec(line);
    if (entry === null) continue;
    let value = entry[2] ?? '';
    // A multi-line array runs to its closing bracket.
    if (value.startsWith('[') && !value.includes(']')) {
      while (at + 1 < lines.length && !value.includes(']')) {
        at += 1;
        value += ` ${withoutComment(lines[at] ?? '').trim()}`;
      }
    }
    const name = (entry[1] ?? '').replace(/["']/g, '').replace(/\s*\.\s*/g, '.').trim();
    out.push({ key: table === '' ? name : `${table}.${name}`, value: value.trim() });
  }
  return out;
}

/** The last value given for `key`, or `undefined`. */
function last(entries: ReadonlyArray<{ key: string; value: string }>, key: string): string | undefined {
  return entries.filter((entry) => entry.key === key).at(-1)?.value;
}

/** The settings as `codexDir/config.toml` gives them; the defaults when there is no file. */
export async function codexSettings(codexDir: string): Promise<CodexSettings> {
  const found = await readInside(join(codexDir, 'config.toml'), codexDir, { maxBytes: 1024 * 1024 });
  if (found.kind !== 'ok') return DEFAULTS;
  return codexSettingsOf(found.text);
}

/** The settings in one `config.toml` text. */
export function codexSettingsOf(text: string): CodexSettings {
  const entries = tomlEntries(text);
  return {
    memories: last(entries, 'features.memories') === 'true',
    fallbackNames: stringArray(last(entries, 'project_doc_fallback_filenames')),
    docMaxBytes: byteCount(last(entries, 'project_doc_max_bytes')),
  };
}

/** A plain whole number of bytes (`65536`, `65_536`); anything else as Codex's default. */
function byteCount(value: string | undefined): number {
  if (value === undefined || !/^\d[\d_]*$/.test(value)) return CODEX_DOC_MAX_BYTES;
  const bytes = Number(value.replace(/_/g, ''));
  return Number.isSafeInteger(bytes) ? bytes : CODEX_DOC_MAX_BYTES;
}

/** `["a", 'b']` as its strings; anything else as none. A name with a folder in it is not a file name and is left out. */
function stringArray(value: string | undefined): string[] {
  if (value === undefined || !value.startsWith('[')) return [];
  const out: string[] = [];
  for (const match of value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)) {
    const name = (match[1] ?? match[2] ?? '').trim();
    if (name !== '' && !name.includes('/') && !name.includes('\\') && !out.includes(name)) out.push(name);
  }
  return out;
}
