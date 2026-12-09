/**
 * Cutting a long rules file (CLAUDE.md, AGENTS.md, a global file) down to
 * what every message needs. What stays: the opening, build/test/run
 * commands, any line that forbids or says always/never, short sections and
 * code blocks. Every other `##` section moves, one Harbor rule per bullet or
 * paragraph, which Harbor hands over only when a task needs it. Nothing is
 * deleted: the moved text lives on as Harbor rules.
 */

import { withoutTrailing } from './text';

/** A line that forbids, or says always or never ("every", "must" and "required" say always too). */
const MUST =
  /\b(?:never|always|every|must|required|don't|do not|dont|must not|mustn't|cannot|can't|forbidden|not allowed|avoid|no longer)\b/i;
/** A word written in capitals for weight: "for ANY non-trivial task", "STOP and re-plan". */
const EMPHASIS = /\b(?:ANY|ALL|ONLY|MUST|NEVER|ALWAYS|STOP|IMPORTANT|NOT|NO)\b/;
/** A command in backticks: "`pnpm test`", "`make build`". */
const COMMAND =
  /`[^`]*\b(?:npm|pnpm|pnpx|npx|yarn|bun|bunx|deno|node|tsx|make|cargo|go|python3?|pytest|uv|pip|poetry|docker|gradle|mvn|dotnet|turbo|nx|vitest|jest|playwright)\b[^`]*`/;
/** A build, test or run command written plainly: "pnpm test", "npm run build", "make dev". */
const BARE_COMMAND =
  /\b(?:npm|pnpm|yarn|bun|npx|make|cargo|go|uv|deno|turbo|nx)\s+(?:run\s+)?(?:test|tests|build|dev|start|serve|e2e|lint|typecheck|check|install|i|ci)\b/i;
/** A section about how to build, test and run: kept whole. */
const COMMAND_SECTION =
  /\b(?:commands?|scripts?|build(?:ing)?|setup|set up|getting started|quick ?start|development|running|run|install(?:ation)?)\b/i;
/** A section this short stays as it is. */
const SHORT_SECTION = 3;

interface Unit {
  lines: string[];
  keep: boolean;
  /** A `###` heading: kept only when something under it stays. */
  heading?: boolean;
}

export interface CutResult {
  /** The file after the cut. */
  after: string;
  /** Each moved bullet or paragraph, as a self-contained rule. */
  moved: string[];
}

const isBullet = (line: string): boolean =>
  /^ {0,1}(?:[-*+]|\d+[.)])\s/.test(line);
const isHeading = (line: string): boolean => /^#{1,6}\s/.test(line);
const isFence = (line: string): boolean => /^\s*(?:```|~~~)/.test(line);

/** The bullets, paragraphs, code blocks and sub-headings of one section's body. */
function unitsOf(body: readonly string[]): Unit[] {
  const units: Unit[] = [];
  let current: Unit | null = null;
  let inFence = false;
  for (const line of body) {
    if (inFence) {
      current!.lines.push(line);
      if (isFence(line)) inFence = false;
      continue;
    }
    if (isFence(line)) {
      current = { lines: [line], keep: true };
      units.push(current);
      inFence = true;
      continue;
    }
    if (line.trim() === '') {
      current = null;
      continue;
    }
    if (isHeading(line)) {
      units.push({ lines: [line], keep: false, heading: true });
      current = null;
      continue;
    }
    // An indented line goes with the bullet or paragraph above it.
    const continues = current && (/^\s/.test(line) || !isBullet(line));
    if (current && continues) {
      current.lines.push(line);
      continue;
    }
    current = { lines: [line], keep: false };
    units.push(current);
  }
  for (const unit of units) {
    if (unit.heading || unit.keep) continue;
    const text = unit.lines.join('\n');
    unit.keep =
      MUST.test(text) ||
      EMPHASIS.test(text) ||
      COMMAND.test(text) ||
      BARE_COMMAND.test(text);
  }
  // A sub-heading stays when anything under it stays.
  units.forEach((unit, i) => {
    if (!unit.heading) return;
    for (let j = i + 1; j < units.length && !units[j]!.heading; j++) {
      if (units[j]!.keep) unit.keep = true;
    }
  });
  return units;
}

/** "- **Plan first**: write it down" under "### Workflow": "Workflow: Plan first: write it down". */
function ruleText(heading: string, unit: Unit): string {
  const text = unit.lines
    .join(' ')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  const topic = heading
    .replace(/^#+\s*/, '')
    .replace(/^\d+[.)]\s*/, '')
    .trim();
  return topic ? `${topic}: ${text}` : text;
}

export function cutRulesFile(text: string): CutResult {
  // A JSON body can carry an object where text belongs; a loop must never run to its `length`.
  if (typeof text !== 'string')
    throw new TypeError('a rules file is cut from text');
  // A CRLF file is cut as LF and written back CRLF: the blank lines the cut
  // adds were bare "\n", which left a CRLF file with mixed line endings.
  // A file that already mixes both is cut as it is, so no line it keeps changes.
  if (text.includes('\r\n') && !/(?:^|[^\r])\n/.test(text)) {
    const cut = cutRulesFile(text.replace(/\r\n/g, '\n'));
    return { after: cut.after.replace(/\n/g, '\r\n'), moved: cut.moved };
  }
  const lines = text.split('\n');
  const out: string[] = [];
  const moved: string[] = [];
  let i = 0;
  // The opening, up to the first `##` section, stays.
  while (i < lines.length && !/^##\s/.test(lines[i]!)) out.push(lines[i++]!);
  while (i < lines.length) {
    const heading = lines[i++]!;
    const body: string[] = [];
    while (i < lines.length && !/^#{1,2}\s/.test(lines[i]!))
      body.push(lines[i++]!);
    const content = body.filter((l) => l.trim() !== '' && !isHeading(l));
    if (
      !/^##\s/.test(heading) ||
      content.length < SHORT_SECTION ||
      COMMAND_SECTION.test(heading)
    ) {
      out.push(heading, ...body);
      continue;
    }
    const units = unitsOf(body);
    const kept = units.filter((u) => u.keep);
    // A moved rule is named by its nearest heading, so it reads on its own.
    let topic = heading;
    for (const unit of units) {
      if (unit.heading) topic = unit.lines[0]!;
      else if (!unit.keep) moved.push(ruleText(topic, unit));
    }
    if (kept.length === 0) continue;
    out.push(heading);
    for (const unit of kept) {
      const paragraph = unit.heading || !isBullet(unit.lines[0]!);
      if (paragraph && out[out.length - 1] !== '') out.push('');
      out.push(...unit.lines);
      if (!unit.heading && !isBullet(unit.lines[0]!)) out.push('');
    }
    out.push('');
  }
  // The trailing newlines go by a scan, not `/\n+$/` (quadratic, CodeQL js/polynomial-redos).
  const joined = out.join('\n').replace(/\n{3,}/g, '\n\n');
  const after = joined.endsWith('\n')
    ? withoutTrailing(joined, '\n') + (text.endsWith('\n') ? '\n' : '')
    : joined;
  return { after, moved: moved.filter((m) => m.length > 0) };
}
