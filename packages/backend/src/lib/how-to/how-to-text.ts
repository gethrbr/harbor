import {
  findRiskyHowToContent,
  type RiskyHowToReason,
} from '@/lib/kg/risky-learning';
import {
  kgTrustLead,
  scrubForKgBlock,
  scrubForKgPage,
} from '@/services/knowledge-graph.service';

/**
 * The text rules of a how-to, kept apart from the database so
 * every one of them is a pure function a test can pin.
 */

export const HOW_TO_TITLE_MIN = 3;
export const HOW_TO_TITLE_MAX = 120;
export const HOW_TO_WHEN_MIN = 5;
export const HOW_TO_WHEN_MAX = 300;
export const HOW_TO_BODY_MIN = 20;
/** The same ceiling a learning has (`MAX_LEARNING_BODY_CHARS`). */
export const HOW_TO_BODY_MAX = 8_000;

/** At most this many titles on the first prompt, most opened first. */
export const HOW_TO_INDEX_MAX_ITEMS = 10;
/**
 * The most the title list may cost a first prompt. It is taken out of the
 * budget the rules block gets, so the two together never pass it.
 */
export const HOW_TO_INDEX_MAX_CHARS = 800;
/**
 * …and never more than this share of the resolved budget, so the facts keep
 * most of it: 600 of the default 2,000, about five titles with their
 * when-lines. Below one line's worth there is no list at all.
 */
const HOW_TO_INDEX_BUDGET_SHARE = 0.3;
/** A when-line in the list is a reminder, not the page. */
const HOW_TO_INDEX_WHEN_CHARS = 60;

/** What the list may cost inside a bundle of `budget` characters. */
export function howToIndexAllowance(budget: number): number {
  return Math.min(
    HOW_TO_INDEX_MAX_CHARS,
    Math.floor(budget * HOW_TO_INDEX_BUDGET_SHARE)
  );
}

/**
 * Why a save waits for a person: what the edit added (the four risky shapes),
 * or that it edits a live page another author wrote (`others_page`).
 */
export type HowToHeldReason = RiskyHowToReason | 'others_page';

export interface HowToText {
  readonly title: string;
  readonly whenToUse: string;
  readonly body: string;
}

/**
 * A title or when-line on its way to a model: {@link scrubForKgBlock}, plus
 * the literal `[#n]` the CLI would count as a number this block rendered (the
 * body gets the same in {@link scrubForKgPage}). Without it a saver could title
 * a page `Deploy [#2]` and collect the citation meant for fact #2.
 */
export function scrubHowToLine(value: string): string {
  return scrubForKgBlock(value).replace(/\[#(\d{1,3})\]/g, '(#$1)');
}

/** One line, single spaces, no edges. */
export function cleanHowToLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Line breaks kept, `\r\n` folded, trailing spaces and edge blank lines gone. */
export function cleanHowToBody(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
}

/**
 * What "the same title" means: case and spacing do not make a second page.
 * NFKC so a full-width or ligature lookalike folds onto the page it copies.
 */
export function howToTitleKey(title: string): string {
  return cleanHowToLine(title.normalize('NFKC')).toLowerCase();
}

/**
 * An edit goes live at once unless it adds a link, an install, a risky shell
 * command or a secret the live page did not already have. So the check runs on the lines that are new, not on the page: a page
 * whose second step has always been `curl …` does not wait every time a typo
 * in step five is fixed. A moved line is not new; a changed one is.
 *
 * `live` is null when nothing is live, which makes every line new.
 */
export function riskyAddition(
  live: HowToText | null,
  next: HowToText
): RiskyHowToReason | null {
  const known = new Set(live ? linesOf(live).map((line) => line.trim()) : []);
  const added = linesOf(next).filter(
    (line) => line.trim().length > 0 && !known.has(line.trim())
  );
  return added.length > 0 ? findRiskyHowToContent(added.join('\n')) : null;
}

function linesOf(text: HowToText): string[] {
  return [text.title, text.whenToUse, ...text.body.split('\n')];
}

/** Same content, after the cleaning every save goes through. */
export function sameHowToText(a: HowToText, b: HowToText): boolean {
  return (
    a.title === b.title && a.whenToUse === b.whenToUse && a.body === b.body
  );
}

/**
 * The first-prompt list, a block of its own beside the rules block, the way the
 * person's preferences are. It names the pages and how to open one; it never
 * carries a step, so a page is only read when an agent asks for it by title.
 * That keeps a procedure from being served as a rule on loose word
 * overlap.
 *
 * It opens on `KG_TRUST_LEAD`, as `<knowledge_graph>` does. Each title and
 * when-to-use line is an agent's words, on everyone's first prompt, so
 * the list must say how to read them.
 *
 * Returns null when there is nothing to list.
 */
export function renderHowToIndex(
  items: readonly Pick<HowToText, 'title' | 'whenToUse'>[],
  maxChars: number = HOW_TO_INDEX_MAX_CHARS,
  /** A plain client has no repo, and is given no orders. */
  plain = false
): string | null {
  const open = '<how_tos>';
  // The local edition has one person, whose own agents wrote these.
  const writers = 'your agents';
  const lead =
    `${kgTrustLead()}\n` +
    (plain
      ? `How-tos in this Space, steps ${writers} wrote down. A search with \`howTo\` set to a title opens that page.`
      : `How-tos for this repo, steps ${writers} wrote down. ` +
        'Before doing one of these jobs, open it: harbor_get_knowledge with howTo set to the title.');
  const close = '</how_tos>';
  let used = open.length + lead.length + close.length + 2;
  const lines: string[] = [];
  for (const item of items.slice(0, HOW_TO_INDEX_MAX_ITEMS)) {
    const line = `- ${scrubHowToLine(item.title)}: ${cutOnWord(
      scrubHowToLine(item.whenToUse),
      HOW_TO_INDEX_WHEN_CHARS
    )}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return null;
  return [open, lead, ...lines, close].join('\n');
}

/**
 * One page, opened by title through `harbor_get_knowledge`. It keeps the
 * `<knowledge_graph>` fence and the citation header on purpose: the CLI files
 * a `harbor-applied: #n` under an MCP block only when the tool result carries
 * that fence and a `harbor-served:` line (`scrapeSessionTranscript`), and
 * without them the number would be read against the hook's own set.
 */
export function renderHowToPage(args: {
  readonly page: HowToText;
  readonly version: number;
  readonly updatedAt: Date;
  /** The session's `[#n]` for this page; absent or 0 renders unnumbered. */
  readonly ordinal?: number;
  /** Shown only beside a number, as `renderGroupedOutput` does. */
  readonly citationPrompt?: string;
  /** A plain client reads what the page is, not which tool to call next. */
  readonly plain?: boolean;
}): string {
  const { page, version, updatedAt, ordinal, citationPrompt, plain } = args;
  const numbered = typeof ordinal === 'number' && ordinal > 0;
  const header = numbered && citationPrompt ? `${citationPrompt}\n` : '';
  const lines = [
    `## How-to: ${scrubHowToLine(page.title)}`,
    `${numbered ? `[#${ordinal}] ` : ''}When to use it: ${scrubHowToLine(page.whenToUse)}`,
    '',
    scrubForKgPage(page.body),
    '',
    `Version ${version}, last edited ${updatedAt.toISOString().slice(0, 10)}.` +
      (plain
        ? ''
        : ' If a step here is wrong or out of date, save the fixed page with harbor_save_how_to and the same title.'),
  ];
  return `<knowledge_graph>\n${kgTrustLead()}\n${header}${lines.join('\n')}\n</knowledge_graph>`;
}

/** `block` with `extra` after it, a blank line between; either may be empty. */
export function besideBlock(block: string, extra: string | null): string {
  if (!extra) return block;
  return block ? `${block}\n\n${extra}` : extra;
}

function cutOnWord(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()} …`;
}
