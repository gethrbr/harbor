/**
 * Plain-text helpers for the checks: comparing rules, and editing the line a
 * rule sits on in the full text of its file.
 */
import { createHash } from 'node:crypto';

import type { KnowledgeItem, KnowledgeSnapshot } from './contract';

/** Trimmed, whitespace runs to one space, lowercased: the contract's id rule. */
export function normalizeRule(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** A short stable id for a finding, from its kind and what it is about. */
export function findingId(kind: string, parts: readonly string[]): string {
  const hash = createHash('sha1')
    .update([...parts].sort().join('\n'))
    .digest('hex')
    .slice(0, 12);
  return `${kind}-${hash}`;
}

/**
 * `text` without the run of `char` at its end. A backwards scan: a regex like
 * `/\/+$/` is quadratic on a long run of `char` that is not at the end
 * (CodeQL js/polynomial-redos).
 */
export function withoutTrailing(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) end -= 1;
  return text.slice(0, end);
}

/** "CLAUDE.md" from "/Users/dev/code/shop-web/CLAUDE.md". */
export function fileName(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/**
 * Full file texts the snapshot carries, by path. Empty when the scanner sent
 * none: then no option can rewrite a file, and only Harbor-side options are
 * offered.
 */
export function snapshotFiles(
  snapshot: KnowledgeSnapshot
): Map<string, string> {
  return new Map((snapshot.files ?? []).map((f) => [f.path, f.text]));
}

/** One change to one line: `replace: null` removes the line. */
export interface LineEdit {
  item: KnowledgeItem;
  replace: string | null;
}

/** How far a wrapped bullet may run past its first line when the scanner sent no end line. */
const WRAP_MAX = 12;

/**
 * The lines a rule takes up, first and last (1-based), or null when they no
 * longer hold it. The scanner's `endLine` when it sent one; else the rule's
 * own line; else the line and the ones after it, for a bullet that wraps,
 * until their joined text holds the whole rule.
 */
function ruleLines(
  lines: readonly string[],
  item: KnowledgeItem
): { first: number; last: number } | null {
  const first = item.source.line;
  if (first === null || first < 1 || first > lines.length) return null;
  // A frontmatter fence is never part of a rule: a rule placed on one (a note
  // scanned before its description got its own line) would fold the
  // frontmatter onto one line. The edit is refused and a new scan places it.
  if (/^\s*---\s*$/.test(lines[first - 1]!)) return null;
  const rule = normalizeRule(item.text);
  const holds = (last: number): boolean =>
    normalizeRule(lines.slice(first - 1, last).join(' ')).includes(rule);
  const end = item.source.endLine;
  if (end !== undefined) {
    return end >= first && end <= lines.length && holds(end)
      ? { first, last: end }
      : null;
  }
  const limit = Math.min(lines.length, first + WRAP_MAX);
  for (let last = first; last <= limit; last++) {
    // A blank line or a new bullet ends the rule.
    if (last > first && /^\s*(?:$|[-*+]\s|\d+[.)]\s|#)/.test(lines[last - 1]!))
      return null;
    if (holds(last)) return { first, last };
  }
  return null;
}

/**
 * Where a rule now sits in a file's lines, nearest to `near` and not on a
 * line in `taken`: the first and last line (1-based). A rule on one line is looked for first, then one that
 * wraps onto the next lines. Null when the file no longer holds it.
 */
export function locateRule(
  lines: readonly string[],
  text: string,
  near: number,
  taken: ReadonlySet<number> = new Set()
): { first: number; last: number } | null {
  const wanted = normalizeRule(text);
  for (let span = 0; span <= WRAP_MAX; span++) {
    let best: number | null = null;
    for (let first = 1; first + span <= lines.length; first++) {
      // A line another copy of the rule already stands on is not this one.
      let free = true;
      for (let n = first; n <= first + span; n++)
        if (taken.has(n)) free = false;
      if (!free) continue;
      const joined = (from: number, to: number): string =>
        normalizeRule(lines.slice(from - 1, to).join(' '));
      if (!joined(first, first + span).includes(wanted)) continue;
      // The rule starts on `first` and ends on the last line: it is not
      // wholly on the lines after the first, or before the last.
      if (
        span > 0 &&
        (joined(first + 1, first + span).includes(wanted) ||
          joined(first, first + span - 1).includes(wanted))
      )
        continue;
      if (best === null || Math.abs(first - near) < Math.abs(best - near))
        best = first;
    }
    if (best !== null) return { first: best, last: best + span };
  }
  return null;
}

/**
 * `text` with each edit made on its item's lines, or null when the lines no
 * longer hold the rule (the file changed since the scan), an item has no
 * line, or two edits overlap. A rule that wraps onto more lines is removed
 * or rewritten whole. A replaced rule keeps its bullet and anything around
 * the rule text.
 */
export function editLines(
  text: string,
  edits: readonly LineEdit[]
): string | null {
  // A JSON body can carry an object where text belongs; a loop must never run to its `length`.
  if (typeof text !== 'string' || !Array.isArray(edits)) return null;
  // Each line's own ending, kept apart from its text: a CRLF file must stay
  // CRLF, and a rewritten line once lost its "\r" (or kept it mid-line, when
  // a wrapped rule was joined), leaving the file with mixed line endings.
  const raw = text.split('\n');
  const lines = raw.map((line, i) =>
    i < raw.length - 1 && line.endsWith('\r') ? line.slice(0, -1) : line
  );
  const eolOf = (n: number): string =>
    n >= raw.length ? '' : raw[n - 1]!.endsWith('\r') ? '\r\n' : '\n';
  const byFirst = new Map<number, { edit: LineEdit; last: number }>();
  const taken = new Set<number>();
  for (const edit of edits) {
    const range = ruleLines(lines, edit.item);
    if (!range) return null;
    for (let n = range.first; n <= range.last; n++) {
      if (taken.has(n)) return null;
      taken.add(n);
    }
    byFirst.set(range.first, { edit, last: range.last });
  }
  const out: { text: string; eol: string }[] = [];
  for (let n = 1; n <= lines.length; n++) {
    const at = byFirst.get(n);
    if (!at) {
      out.push({ text: lines[n - 1]!, eol: eolOf(n) });
      continue;
    }
    const { edit, last } = at;
    if (edit.replace !== null) {
      // The wrapped lines join into one, so the new text sits on the first.
      const joined = [
        lines[n - 1]!,
        ...lines.slice(n, last).map((l) => l.trim()),
      ].join(' ');
      out.push({
        text: replaceRuleText(joined, edit.item.text, edit.replace),
        eol: eolOf(last),
      });
    }
    n = last;
  }
  // The last line removed: the line before it ends the file now, as the
  // last one did (with no line ending when the file had none).
  const tail = out[out.length - 1];
  if (tail !== undefined && eolOf(lines.length) === '') tail.eol = '';
  return out.map((line) => line.text + line.eol).join('');
}

function replaceRuleText(line: string, rule: string, next: string): string {
  const at = line.indexOf(rule.trim());
  if (at >= 0) {
    return line.slice(0, at) + next + line.slice(at + rule.trim().length);
  }
  // The rule's spacing or case differs from the line: keep the bullet only.
  const bullet = /^(\s*(?:[-*+]|\d+[.)])\s+)/.exec(line)?.[1] ?? '';
  return bullet + next;
}

/** English list: "Codex", "Codex and Copilot", "Codex, Cursor and Copilot". */
export function listWords(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** "3.9k" for 3900, "800" for 800. */
export function tokensLabel(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  return `${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}k`;
}

/** A quoted rule, cut to fit a card title. */
export function quote(text: string, max = 60): string {
  const flat = text.trim().replace(/\s+/g, ' ');
  if (flat.length <= max) return `"${flat}"`;
  const cut = flat.slice(0, max - 3);
  // Cut at a word, unless that throws away more than half.
  const space = cut.lastIndexOf(' ');
  const kept = space > max / 2 ? cut.slice(0, space) : cut;
  return `"${kept.trimEnd()}..."`;
}

/** Whether an item is in a context part: the part's file, or a file in the part's folder. */
export function inPart(item: KnowledgeItem, partPath: string): boolean {
  const path = item.source.path;
  return (
    path === partPath ||
    path.startsWith(partPath.endsWith('/') ? partPath : `${partPath}/`)
  );
}
