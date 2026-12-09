// The local splitter: one rules file into single rules, with no model.
//
// One item per bullet (nested bullets are their own items), per table row, or per
// short paragraph. Each keeps the 1-based line it starts on and the nearest
// markdown heading above it. Frontmatter, fenced code, HTML comments, headings,
// `@path` import lines and Harbor's own lines are not rules and are skipped.

import { createHash } from 'node:crypto';

import { isHarborLine } from '../rules-import.js';
import { MEMORY_TYPES, type MemoryType } from './contract.js';

export interface SplitRule {
  readonly text: string;
  readonly line: number;
  /** The last line, when the rule is wrapped over more than one. */
  readonly endLine?: number;
  readonly heading: string | null;
  /** The text a rule's forbids are read from, when it is more than `text` (a Codex task group's block). */
  readonly body?: string;
}

const BULLET = /^(\s*)(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/;
// Every pattern here matches in one pass: no lazy group before an optional tail, which
// backtracks in quadratic or worse time on a long line of spaces (see `headingText`).
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/s;
const FENCE = /^\s*(`{3,}|~{3,})/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;

/**
 * Whether a line ends the fence `opener` started. As in CommonMark, only a run of
 * the same character at least as long closes it, with nothing after it: a ```
 * inside a ```` block, or a ~~~ inside a ``` block, is part of the code.
 */
export function closesFence(line: string, opener: string): boolean {
  const run = FENCE_CLOSE.exec(line)?.[1];
  return run !== undefined && run[0] === opener[0] && run.length >= opener.length;
}
/** The run of ``` or ~~~ that opens a fenced code block on this line, else null. */
export function fenceOpener(line: string): string | null {
  return FENCE.exec(line)?.[1] ?? null;
}

/** A table row: `|` first and last. */
function isTableRow(line: string): boolean {
  const bare = line.trim();
  return bare.length >= 2 && bare.startsWith('|') && bare.endsWith('|');
}

/** A heading's text, without the closing `#`s and the spaces around them. */
function headingText(match: RegExpExecArray | null): string | null {
  if (match === null) return null;
  let text = (match[2] ?? '').trimEnd();
  while (text.endsWith('#')) text = text.slice(0, -1);
  return text.trim();
}
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const IMPORT_ONLY = /^@\S+$/;
const HORIZONTAL_RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;

/** Collapses whitespace, the form an item's text and id are built from. */
export function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/**
 * The contract's item id: lowercase hex sha1 of `path + "\n" + text`, where the
 * text is trimmed, whitespace runs become one space, and it is lowercased. The
 * same text again in the same file is its own item: its 2nd, 3rd... occurrence
 * hashes `path + "\n" + text + "\n" + n`, so the first keeps the plain id.
 */
export function itemId(path: string, text: string, occurrence = 1): string {
  const key = `${path}\n${normalizeText(text).toLowerCase()}`;
  return createHash('sha1').update(occurrence === 1 ? key : `${key}\n${occurrence}`).digest('hex');
}

/** Where the body starts: after a leading `---` frontmatter block, else 0. */
function bodyStart(lines: readonly string[]): number {
  if (lines[0]?.trim() !== '---') return 0;
  for (let at = 1; at < lines.length; at += 1) {
    if (lines[at]?.trim() === '---') return at + 1;
  }
  return 0;
}

function tableCells(line: string): string {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim())
    .filter((cell) => cell !== '')
    .join(' | ');
}

export interface SplitOptions {
  /** Drop a bullet that only links to another `.md` note in the same folder (a memory index row). */
  readonly skipLinkRows?: boolean;
}

interface OpenItem {
  readonly parts: string[];
  readonly line: number;
  last: number;
  readonly indent: number;
  readonly bullet: boolean;
}

/** A row that only links to another note in the same folder, maybe with a short hook after it. */
const LINK_ROW = /^\[[^\]]*\]\((?:\.\/)?[^)\s/]+\.md\)\s*(?:[-:\u2013\u2014]\s.*)?$/;

/** The rules in one file's text, in file order. Never throws. */
export function splitRules(content: string, options: SplitOptions = {}): SplitRule[] {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const out: SplitRule[] = [];
  let heading: string | null = null;
  // `as`, so the compiler does not narrow it to `null` past the closures that set it.
  let open = null as OpenItem | null;
  let fence: string | null = null;
  let inComment = false;
  let tableHeaderPending = false;

  const closeOpen = (): void => {
    const item = open;
    open = null;
    if (item === null) return;
    const text = normalizeText(item.parts.join(' '));
    if (text === '' || IMPORT_ONLY.test(text)) return;
    if (options.skipLinkRows === true && LINK_ROW.test(text)) return;
    out.push({ text, line: item.line, ...(item.last > item.line ? { endLine: item.last } : {}), heading });
  };
  const start = (text: string, line: number, indent: number, bullet: boolean): void => {
    closeOpen();
    open = { parts: [text], line, last: line, indent, bullet };
  };

  for (let at = bodyStart(lines); at < lines.length; at += 1) {
    const raw = lines[at] ?? '';
    const lineNo = at + 1;

    if (fence !== null) {
      if (closesFence(raw, fence)) fence = null;
      continue;
    }
    if (inComment) {
      if (raw.includes('-->')) inComment = false;
      continue;
    }
    const fenceMatch = FENCE.exec(raw);
    if (fenceMatch) {
      closeOpen();
      fence = fenceMatch[1] ?? '```';
      continue;
    }
    if (raw.trim().startsWith('<!--')) {
      closeOpen();
      if (!raw.includes('-->')) inComment = true;
      continue;
    }
    if (raw.trim() === '') {
      closeOpen();
      tableHeaderPending = false;
      continue;
    }
    // An `@path` import line is never a rule, nor part of one, even when two sit together.
    if (isHarborLine(raw) || IMPORT_ONLY.test(raw.trim())) {
      closeOpen();
      continue;
    }
    const headingMatch = headingText(HEADING.exec(raw));
    if (headingMatch !== null) {
      closeOpen();
      const text = normalizeText(headingMatch);
      heading = text === '' ? null : text;
      continue;
    }
    if (HORIZONTAL_RULE.test(raw)) {
      closeOpen();
      continue;
    }
    if (isTableRow(raw)) {
      closeOpen();
      // A table's first row is its header, the `|---|` row under it is layout.
      const next = lines[at + 1] ?? '';
      if (TABLE_RULE.test(next)) {
        tableHeaderPending = true;
        continue;
      }
      if (TABLE_RULE.test(raw)) continue;
      if (tableHeaderPending || isTableRow(lines[at - 1] ?? '')) {
        start(tableCells(raw), lineNo, 0, false);
        closeOpen();
      }
      continue;
    }
    const bullet = BULLET.exec(raw);
    if (bullet) {
      start(bullet[2] ?? '', lineNo, (bullet[1] ?? '').length, true);
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    const text = raw.trim().replace(/^>\s?/, '');
    if (open !== null && (!open.bullet || indent > open.indent)) {
      open.parts.push(text);
      open.last = lineNo;
      continue;
    }
    start(text, lineNo, indent, false);
  }
  closeOpen();
  return out;
}

/** A frontmatter `description:` value, unquoted, and its line (1-based). */
function frontmatterDescription(
  lines: readonly string[],
  end: number
): { value: string; line: number } | null {
  for (let at = 1; at < end - 1; at += 1) {
    const match = /^description:\s*(.*)$/.exec(lines[at] ?? '');
    if (match === null) continue;
    const value = (match[1] ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');
    return value === '' ? null : { value, line: at + 1 };
  }
  return null;
}

/**
 * A memory note's kind: its frontmatter `type:`, top level or under `metadata:`
 * (Claude Code writes both). Null without frontmatter or a known kind.
 */
export function noteMemoryType(content: string): MemoryType | null {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const end = bodyStart(lines);
  for (let at = 1; at < end - 1; at += 1) {
    const value = /^\s*type:\s*(["']?)([A-Za-z]+)\1\s*$/.exec(lines[at] ?? '')?.[2]?.toLowerCase();
    const known = MEMORY_TYPES.find((type) => type === value);
    if (known !== undefined) return known;
  }
  return null;
}

/** The notes in the same folder a memory file links to, `[title](note.md)`, by file name. */
export function linkedNotes(content: string): string[] {
  const out: string[] = [];
  for (const match of content.matchAll(/\]\(\s*(?:\.\/)?([^)\s/#]+\.md)(?:#[^)\s]*)?\s*\)/g)) {
    if (match[1] !== undefined) out.push(match[1]);
  }
  return out;
}

/** The `[[slug]]` links a memory file holds, without an `|alias` or `#heading`, by slug. */
export function wikiLinks(content: string): string[] {
  const out: string[] = [];
  for (const match of content.matchAll(/\[\[([^\]|#\n]+)(?:[#|][^\]\n]*)?\]\]/g)) {
    const slug = match[1]?.trim();
    if (slug) out.push(slug);
  }
  return out;
}

/**
 * A memory note as one rule: its title. That is a `#` heading the body opens with,
 * else the frontmatter `description` (Claude Code's one-line summary of the note),
 * else the body's first line. `null` for an empty note.
 */
export function noteTitle(content: string): SplitRule | null {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const start = bodyStart(lines);
  let first = start;
  while (first < lines.length && (lines[first] ?? '').trim() === '') first += 1;
  const opening = lines[first] ?? '';
  const heading = headingText(HEADING.exec(opening));
  if (heading !== null && normalizeText(heading) !== '') {
    return { text: normalizeText(heading), line: first + 1, heading: null };
  }
  const description = start > 0 ? frontmatterDescription(lines, start) : null;
  // The description's own line: an edit of the note's words rewrites that line
  // only. Line 1 (the `---`) made an edit fold the frontmatter onto one line.
  if (description !== null) return { text: normalizeText(description.value), line: description.line, heading: null };
  const text = normalizeText(opening.replace(BULLET, '$2'));
  return text === '' ? null : { text, line: first + 1, heading: null };
}

// Codex memory, in the layout the memory consolidation prompt in Codex CLI 0.172.0
// spells out (`memories/` in the Codex folder):
// - `memory_summary.md` opens with `v1`, then `## User Profile`, `## User preferences`,
//   `## General Tips` and `## What's in Memory` (pointers to rollout summaries). It is
//   the one file injected at the start of every new session.
// - `MEMORY.md` is the handbook Codex opens on demand: one block per task family, each
//   starting `# Task Group: <name>`, then `scope:` and `applies_to:` lines, then
//   `## Task <n>` sections (rollout_summary_files, keywords) and the block's
//   `## User preferences`, `## Reusable knowledge` and `## Failures and how to do differently`.
// - `raw_memories.md` and `rollout_summaries/*.md` are Codex's working inputs, not memory.

/** The `memory_summary.md` sections that hold rules; the profile and the pointers do not. */
const CODEX_SUMMARY_SECTIONS: ReadonlySet<string> = new Set(['user preferences', 'general tips']);

/** `memory_summary.md`: one rule per bullet under `## User preferences` and `## General Tips`. */
export function codexSummaryRules(content: string): SplitRule[] {
  return splitRules(content).filter((rule) => rule.heading !== null && CODEX_SUMMARY_SECTIONS.has(rule.heading.toLowerCase()));
}

const TASK_GROUP = /^#\s+Task Group:(.*)$/s;
const SCOPE_LINE = /^scope:(.*)$/s;

interface OpenGroup {
  readonly name: string;
  readonly line: number;
  scope: string | null;
  readonly body: string[];
}

/**
 * `MEMORY.md`: one rule per `# Task Group:` block, read as its name and its `scope:`
 * line; the whole block is its body, where a forbid would sit. Text before the first
 * block, and a block with no name, is not a rule.
 */
export function codexTaskGroups(content: string): SplitRule[] {
  const out: SplitRule[] = [];
  // `as`, so the compiler does not narrow it to `null` past the closure that sets it.
  let open = null as OpenGroup | null;
  const close = (): void => {
    const group = open;
    open = null;
    if (group === null || normalizeText(group.name) === '') return;
    const text = normalizeText(group.scope === null ? group.name : `${group.name}: ${group.scope}`);
    out.push({ text, line: group.line, heading: null, body: group.body.join('\n') });
  };
  let fence: string | null = null;
  content
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .forEach((raw, at) => {
      if (fence !== null) {
        if (closesFence(raw, fence)) fence = null;
      } else {
        const opensFence = FENCE.exec(raw);
        const group = opensFence === null ? TASK_GROUP.exec(raw) : null;
        if (opensFence !== null) fence = opensFence[1] ?? null;
        if (group !== null) {
          close();
          open = { name: (group[1] ?? '').trim(), line: at + 1, scope: null, body: [] };
          return;
        }
        const scope = open !== null && open.scope === null ? SCOPE_LINE.exec(raw.trim()) : null;
        const scopeText = (scope?.[1] ?? '').trim();
        if (open !== null && scopeText !== '') open.scope = scopeText;
      }
      open?.body.push(raw);
    });
  close();
  return out;
}
