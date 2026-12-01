/**
 * The shared sectioning policy: how a long document becomes distill-sized
 * units, each with its own conversation and its own 2-atom budget.
 *
 * `notion-fetch.ts` re-exports every name below, so there is one implementation
 * and one set of thresholds. The tokenizer is source-specific (Notion walks
 * block objects, markdown scans `#`/`##` lines), but everything downstream
 * (merge-forward, the char ceiling, the section cap) is policy. A tokenizer's
 * only job is to emit `RenderedNode[]`.
 *
 * Pure: no DB, no API, no LLM, no network.
 */
import logger from '@/lib/utils/logger';

/**
 * A section shorter than this merges FORWARD into the next one (backward when it
 * is last). Stops "## Links" - three bullets - from claiming a whole section's
 * 2-atom budget, which is the failure mode a per-section budget introduces.
 */
export const MIN_SECTION_CHARS = 400;

/**
 * Load-bearing beyond chunking: `distillSourceEvent` passes `event.text`
 * straight into the L2 prompt with no truncation anywhere. Slack threads and PR
 * bodies are self-limiting; a Notion page and a `docs/*.md` plan are not. Nothing
 * else in the pipeline bounds the tokens of one distill call, so this constant is
 * the only thing between us and a 200KB document becoming one enormous Haiku call.
 */
export const MAX_SECTION_CHARS = 12_000;

/**
 * Per-document section ceiling. Also the per-document atom ceiling in disguise:
 * each section carries its own `MAX_ATOMS_PER_ITEM = 2` budget, so this caps one
 * document at 16 candidate atoms. It is the only code-level brake on per-document
 * fan-out (`capFanOut` is per-conversation), so lower THIS first if a volume bar
 * slips.
 */
export const MAX_SECTIONS_PER_PAGE = 8;

/** The document title is prefixed to every section; bound it so the ceiling holds. */
export const MAX_TITLE_CHARS = 200;

/**
 * A rendered node from a source-specific tokenizer. `heading` is set only for a
 * TOP-LEVEL h1/h2 - the one thing that becomes a section boundary rather than a
 * line of body text.
 */
export interface RenderedNode {
  heading: 1 | 2 | null;
  text: string;
}

/** One distill unit: its own conversation, its own 2-atom budget. */
export interface DocumentSection {
  index: number;
  /** The section's primary heading, for diagnostics. Null = pre-heading intro. */
  heading: string | null;
  /** The self-describing text handed to the distiller. */
  text: string;
  /**
   * The page's opening section, for every section after the first; null on the
   * first. Only the fact check reads it (`fact-check.ts`): a page says once, at
   * the top, that it is a proposal or which option it chose, and a check shown
   * one later section could not know. The distiller never sees it.
   */
  lead: string | null;
  /**
   * The end of the page's last section, for every section before the last; null
   * on the last. Also only for the fact check: a page that lists problems first
   * may say at its end that they were fixed, and a check shown only a middle
   * section would keep the problems as still true.
   */
  ending: string | null;
}

/** The opening section rides along to the check up to this; its top is what says what the page is. */
export const MAX_LEAD_CHARS = 1_500;

/** The last section rides along up to this, from its end, which is where a page records how the work ended. */
export const MAX_ENDING_CHARS = 1_000;

/** A section under construction: text with its headings already inline. */
interface Chunk {
  heading: string | null;
  text: string;
}

function joinChunks(...parts: Array<string | undefined>): string {
  return parts
    .map((part) => part?.trim() ?? '')
    .filter((part) => part.length > 0)
    .join('\n\n');
}

/** Split the rendered node stream on top-level h1/h2 boundaries. */
function toChunks(nodes: RenderedNode[]): Chunk[] {
  const chunks: Chunk[] = [{ heading: null, text: '' }];
  const lines: string[][] = [[]];

  for (const node of nodes) {
    if (node.heading !== null) {
      chunks.push({ heading: node.text || null, text: '' });
      lines.push([]);
      continue;
    }
    lines[lines.length - 1].push(node.text);
  }

  const built = chunks.map((chunk, i) => ({
    heading: chunk.heading,
    text: joinChunks(
      chunk.heading ? `## ${chunk.heading}` : undefined,
      lines[i].join('\n')
    ),
  }));

  // A document that OPENS with a heading has an empty pre-heading chunk; drop it.
  return built.filter((chunk) => chunk.text.length > 0);
}

/**
 * Merge sub-floor chunks FORWARD into the next (backward when last). Forward, not
 * backward, is what preserves document order: the carried text came from EARLIER
 * in the document, so prepending it to the next chunk reads as the author wrote it.
 */
function applyMergeFloor(chunks: Chunk[]): Chunk[] {
  const merged: Chunk[] = [];
  let carried: Chunk | null = null;

  for (const chunk of chunks) {
    const combined: Chunk = carried
      ? { heading: carried.heading, text: joinChunks(carried.text, chunk.text) }
      : chunk;

    if (combined.text.length < MIN_SECTION_CHARS) {
      carried = combined;
      continue;
    }
    merged.push(combined);
    carried = null;
  }

  if (carried) {
    if (merged.length === 0) {
      // The whole document is under the floor - one section, as written.
      merged.push(carried);
    } else {
      const last = merged[merged.length - 1];
      merged[merged.length - 1] = {
        heading: last.heading,
        text: joinChunks(last.text, carried.text),
      };
    }
  }
  return merged;
}

/** Split an oversized chunk at paragraph boundaries; continuations keep the heading. */
function applyCharCeiling(chunk: Chunk): Chunk[] {
  if (chunk.text.length <= MAX_SECTION_CHARS) return [chunk];

  const prefix = chunk.heading ? `## ${chunk.heading}\n` : '';
  const parts: Chunk[] = [];
  let current = '';

  const flush = (): void => {
    if (!current.trim()) return;
    parts.push({
      heading: chunk.heading,
      text: parts.length === 0 ? current : `${prefix}${current}`,
    });
    current = '';
  };

  for (const paragraph of chunk.text.split('\n\n')) {
    const budget =
      MAX_SECTION_CHARS - (parts.length === 0 ? 0 : prefix.length) - 2;
    if (current && current.length + paragraph.length + 2 > budget) flush();

    if (paragraph.length > budget) {
      // A single paragraph over the ceiling: hard-slice it. Rare, and better than
      // dropping it - the quote guard only needs the text to be present.
      for (let at = 0; at < paragraph.length; at += budget) {
        current = paragraph.slice(at, at + budget);
        if (at + budget < paragraph.length) flush();
      }
      continue;
    }
    current = current ? `${current}\n\n${paragraph}` : paragraph;
  }
  flush();
  return parts.length > 0 ? parts : [chunk];
}

/**
 * Merge neighbouring chunks, the smallest pair first, until `max` remain or no
 * pair fits under `MAX_SECTION_CHARS`. Neighbours only, so the text stays in the
 * order the author wrote it, and each merged chunk keeps its headings inline.
 */
function packChunks(chunks: Chunk[], max: number): Chunk[] {
  const packed = chunks.slice();
  while (packed.length > max) {
    let bestAt = -1;
    let bestLength = MAX_SECTION_CHARS + 1;
    for (let at = 0; at + 1 < packed.length; at++) {
      // +2 is the blank line `joinChunks` puts between them.
      const length = packed[at].text.length + packed[at + 1].text.length + 2;
      if (length < bestLength) {
        bestAt = at;
        bestLength = length;
      }
    }
    if (bestAt === -1) break;
    packed.splice(bestAt, 2, {
      heading: packed[bestAt].heading,
      text: joinChunks(packed[bestAt].text, packed[bestAt + 1].text),
    });
  }
  return packed;
}

/**
 * Fill each section to the char ceiling, line by line, for a page whose text
 * fits but whose neighbouring sections are too big to merge whole. A section
 * boundary can now fall inside a heading's text, which is why this runs only
 * after `packChunks` stalls.
 */
function refillChunks(chunks: Chunk[]): Chunk[] {
  const filled: Chunk[] = [];
  let current: Chunk | null = null;
  for (const chunk of chunks) {
    // The empty line keeps the blank line between two chunks.
    for (const line of [...chunk.text.split('\n'), '']) {
      if (
        current &&
        current.text.length + line.length + 1 > MAX_SECTION_CHARS
      ) {
        filled.push(current);
        current = null;
      }
      current = current
        ? { heading: current.heading, text: `${current.text}\n${line}` }
        : { heading: chunk.heading, text: line };
    }
  }
  if (current) filled.push(current);
  return filled
    .map((chunk) => ({ heading: chunk.heading, text: chunk.text.trim() }))
    .filter((chunk) => chunk.text.length > 0);
}

/**
 * Enforce the per-document section ceiling by packing sections evenly, so a long
 * page sends its whole text and no more model calls than the ceiling allows.
 *
 * Folding everything past the last section into it would cut the end of a long
 * page, and the end is where a page records what was decided and rejected.
 *
 * A page that cannot fit keeps its opening and its ending and loses the middle,
 * and says so, because a document big enough to lose content must not be
 * reported on quietly as a whole. Prose only: a rules file is cut at its ceiling
 * and the cut is counted instead (`MAX_RULES_SECTIONS` says why).
 */
function capSections(
  sized: Chunk[],
  max: number,
  context: { logLabel: string; logContext: Record<string, unknown> }
): Chunk[] {
  if (sized.length <= max) return sized;

  const packed = packChunks(sized, max);
  if (packed.length <= max) return packed;

  const filled = refillChunks(packed);
  if (filled.length <= max) return filled;

  const opening = Math.ceil(max / 2);
  const ending = filled.length - (max - opening);
  logger.warn(
    `[${context.logLabel}] page exceeded the section ceiling: truncated`,
    {
      ...context.logContext,
      sections: filled.length,
      kept: max,
      droppedChars: filled
        .slice(opening, ending)
        .reduce((sum, chunk) => sum + chunk.text.length, 0),
    }
  );
  return [...filled.slice(0, opening), ...filled.slice(ending)];
}

/** Chunks → the distiller's self-describing sections. */
function toSections(kept: Chunk[], title: string): DocumentSection[] {
  const heading = title.slice(0, MAX_TITLE_CHARS);
  const lead = kept[0]?.text.slice(0, MAX_LEAD_CHARS) ?? null;
  const last = kept.length - 1;
  const ending = kept[last]?.text.slice(-MAX_ENDING_CHARS) ?? null;
  return kept.map((chunk, index) => ({
    index,
    heading: chunk.heading,
    // Self-describing on purpose: `coalesceEvents` prefixes every line with the
    // actor's display name, and a Notion actor is an opaque UUID. Naming the
    // document and the section inside the text means that UUID is harmless
    // context instead of the only framing the model gets.
    text: `# ${heading}\n\n${chunk.text}`,
    lead: index === 0 ? null : lead,
    ending: index === last ? null : ending,
  }));
}

/**
 * Nodes → sections. Pure, so the splitting rules are testable with no network.
 *
 * `logLabel` names the caller in the truncation warning, because a document big
 * enough to lose content has to say WHICH reader lost it - the alternative is a
 * distiller quietly reporting on half a document. `logContext` is spread into
 * that warning verbatim so each caller keeps its OWN identifier key (`pageId`
 * for Notion, `path` for a repo doc) - this is a refactor, and a shared helper
 * must not silently rewrite an existing log's shape.
 */
export function sectionizeNodes(
  nodes: RenderedNode[],
  title: string,
  context: { logLabel: string; logContext: Record<string, unknown> }
): DocumentSection[] {
  const sized = applyMergeFloor(toChunks(nodes)).flatMap(applyCharCeiling);
  if (sized.length === 0) return [];
  return toSections(capSections(sized, MAX_SECTIONS_PER_PAGE, context), title);
}

// ── The markdown tokenizer ──────────────────────────────────────────────────

/** An ATX heading line: `# Title` … `###### Title`. */
const ATX_HEADING = /^(#{1,6})\s+(.*)$/;

/** A fenced code block delimiter - ``` or ~~~, with an optional language. */
const FENCE = /^(?:```|~~~)/;

/**
 * Markdown text to `RenderedNode[]`, so a `.md` file feeds the same policy a
 * Notion page does.
 *
 * Only `#` and `##` become section boundaries, mirroring Notion's depth-0
 * heading_1/heading_2 rule. `###` and deeper stay inline: an ADR's
 * `### Consequences` is part of its decision, and splitting there would strip
 * the rationale from the decision it explains.
 *
 * Fenced code blocks are tracked so a `# comment` in a shell snippet cannot open
 * a phantom section.
 */
export function markdownToNodes(markdown: string): RenderedNode[] {
  const nodes: RenderedNode[] = [];
  let inFence = false;

  for (const line of markdown.split('\n')) {
    if (FENCE.test(line.trim())) {
      inFence = !inFence;
      nodes.push({ heading: null, text: line });
      continue;
    }

    const heading = inFence ? null : line.match(ATX_HEADING);
    if (heading && heading[1].length <= 2) {
      nodes.push({
        heading: heading[1].length === 1 ? 1 : 2,
        text: heading[2].trim(),
      });
      continue;
    }
    nodes.push({ heading: null, text: line });
  }

  return nodes;
}

/**
 * Strip a leading YAML front-matter block (`---` … `---`), which is metadata, not
 * prose. Left in, it reaches the L2 prompt as a wall of `key: value` lines that
 * the prose floor correctly ignores but the distiller would still be billed for.
 */
function stripFrontMatter(markdown: string): string {
  if (!markdown.startsWith('---\n')) return markdown;
  const end = markdown.indexOf('\n---', 4);
  if (end === -1) return markdown;
  const after = markdown.indexOf('\n', end + 1);
  return after === -1 ? '' : markdown.slice(after + 1);
}

/**
 * A markdown document → distill-sized sections. The doc arm's entry point, and
 * the twin of `fetchSectionedPage`'s tail for Notion.
 *
 * `logLabel` only names the emitter in the truncation warnings, but it defaults
 * to the repo-markdown arm that first needed this function rather than to
 * something neutral - so a second caller that forgets to pass it reports its
 * dropped sections under the WRONG source, which is worse than unlabelled. Drive
 * is that second caller.
 */
export function sectionizeMarkdown(
  markdown: string,
  title: string,
  documentId: string,
  logLabel = 'github-doc'
): DocumentSection[] {
  return sectionizeNodes(markdownToNodes(stripFrontMatter(markdown)), title, {
    logLabel,
    logContext: { path: documentId },
  });
}

/**
 * The rules sectionizer. A rules file cannot use the prose policy above:
 * sections split on top-level h1/h2 only, each with its own 2-atom budget. A
 * rules file is a list of N atomic rules, so a `CLAUDE.md` with 6 `##` sections
 * would yield at most 12 atoms from 40 rules, and a flat file with no headings
 * would yield 2, with no error.
 *
 * So the unit here is the rule. Rules are packed `RULES_PER_SECTION` at a time,
 * and the arm's atom cap is the same number, so N rules always get at least N
 * slots. Move the two constants together (`RULES_MAX_ATOMS_PER_SECTION` is in
 * `distill-engine.ts`).
 */

/**
 * Rule-units per section, and (with `RULES_MAX_ATOMS_PER_SECTION`) the
 * per-section atom budget. Six because L3's `maxTokens: 2500` prices about 12
 * atoms at about 200 tokens each, and a cap the response can be truncated below
 * is not a cap.
 */
export const RULES_PER_SECTION = 6;

/**
 * Per-file rule ceiling, in sections of `RULES_PER_SECTION`: 8 x 6 = 48 rules
 * read from one file, held at the prose arm's `MAX_SECTIONS_PER_PAGE`.
 *
 * Past the ceiling the rules are not read, and that is reported, not folded.
 * A folded section carries far more than six rules, so the model writes past
 * L3's `maxTokens`, no object comes back, and the whole section is lost. The
 * tail is counted in `RulesFileSections`, logged, and reported back.
 *
 * The ceiling counts sections of rules, not model calls: a section over
 * `MAX_SECTION_CHARS` is split into more calls, each within six rules.
 */
export const MAX_RULES_SECTIONS = 8;

/**
 * The hard bound on model calls for one rules file, when sections of long
 * rules split. Only a file of a few huge rules reaches it (the corpus peak is
 * 11); what it cuts is counted as not read, like the tail past
 * `MAX_RULES_SECTIONS`.
 */
export const MAX_RULES_SECTION_CALLS = 2 * MAX_RULES_SECTIONS;

/** A top-level list item: `- rule`, `* rule`, `+ rule`, `1. rule`, `1) rule`. */
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d+[.)])\s+/;

/** A continuation line - a sub-bullet or wrapped text belonging to the rule above. */
const CONTINUATION = /^\s{2,}\S/;

/** One rule and everything hanging off it (sub-bullets, wrapped lines, a snippet). */
interface RuleUnit {
  text: string;
  /** Nearest enclosing heading, so a rule keeps its topic when it opens a section. */
  heading: string | null;
}

/** Every non-blank line is a heading, so carries no rule, must not spend a slot. */
function isHeadingOnly(text: string): boolean {
  const lines = text.split('\n').filter((line) => line.trim());
  return (
    lines.length > 0 && lines.every((line) => ATX_HEADING.test(line.trim()))
  );
}

/**
 * Markdown → rule-units.
 *
 * A unit starts at a top-level list item, at a heading, or after a blank line;
 * indented sub-bullets and wrapped lines stay with the rule they belong to,
 * because "never use `any`" and its three sub-clauses are ONE rule and splitting
 * them would strip the qualification from the rule it qualifies.
 *
 * Fence-tracked for the same reason `markdownToNodes` is: a `# comment` or a
 * `- flag` inside a shell snippet is not a rule, and a rules file is full of
 * example commands.
 */
function toRuleUnits(markdown: string): RuleUnit[] {
  const units: RuleUnit[] = [];
  let buffer: string[] = [];
  let bufferHeading: string | null = null;
  let activeHeading: string | null = null;
  let inFence = false;
  let afterBlank = false;

  const flush = (): void => {
    const text = buffer.join('\n').trim();
    buffer = [];
    if (text) units.push({ text, heading: bufferHeading });
    bufferHeading = activeHeading;
  };

  for (const line of markdown.split('\n')) {
    if (FENCE.test(line.trim())) {
      inFence = !inFence;
      buffer.push(line);
      afterBlank = false;
      continue;
    }
    if (inFence) {
      buffer.push(line);
      continue;
    }
    if (!line.trim()) {
      buffer.push(line);
      afterBlank = true;
      continue;
    }

    if (ATX_HEADING.test(line)) {
      flush();
      activeHeading = line.trim();
      bufferHeading = activeHeading;
      buffer.push(line);
      afterBlank = false;
      continue;
    }

    const continuation = CONTINUATION.test(line);
    if (!continuation && (LIST_ITEM.test(line) || afterBlank)) flush();
    buffer.push(line);
    afterBlank = false;
  }
  flush();

  return mergeHeadingOnlyUnits(units);
}

/**
 * Fold a bare heading into the rule that follows it. Without this, `## TypeScript`
 * on its own line consumes one of the section's six slots and the section carries
 * five rules - a per-heading tax that would make the budget arithmetic a lie.
 */
function mergeHeadingOnlyUnits(units: RuleUnit[]): RuleUnit[] {
  const out: RuleUnit[] = [];
  let carried: string[] = [];

  for (const unit of units) {
    if (isHeadingOnly(unit.text)) {
      carried.push(unit.text);
      continue;
    }
    out.push(
      carried.length
        ? { text: joinChunks(...carried, unit.text), heading: unit.heading }
        : unit
    );
    carried = [];
  }

  // Trailing headings with nothing under them: keep them attached rather than
  // emitting a section that is pure structure and would fail the prose floor.
  if (carried.length) {
    if (out.length === 0)
      return [{ text: joinChunks(...carried), heading: null }];
    const last = out[out.length - 1];
    out[out.length - 1] = {
      heading: last.heading,
      text: joinChunks(last.text, ...carried),
    };
  }
  return out;
}

/** The heading text a packed section reports, `#`s stripped. */
function sectionHeading(group: RuleUnit[]): string | null {
  const first = group[0];
  const inline = first.text
    .split('\n')
    .find((line) => ATX_HEADING.test(line.trim()));
  const raw = inline ?? first.heading;
  return raw ? raw.trim().replace(ATX_HEADING, '$2').trim() || null : null;
}

/**
 * An agent-rules file → distill-sized sections, `RULES_PER_SECTION` rules each.
 *
 * A section that does not OPEN with a heading is prefixed with its enclosing one,
 * so the fourth section of a `## TypeScript` block still says TypeScript. Without
 * it the model reads six naked imperatives with no idea what they govern, and
 * writes six atoms that are true of nothing in particular.
 */
/**
 * Lines Harbor itself writes into a repo's agent-rules files, matched by their
 * distinctive opening so a bulleted or re-wrapped copy still matches, and a
 * repo's own rule that merely names the docs folder does not.
 *
 * They are Harbor's install, not the repo's rules. The CLI's import strips them
 * (`packages/cli/src/rules-import.ts`), but the GitHub and GitLab rules arms
 * read the committed file as it is. Keep in sync with `POINTER_LINE`
 * (`packages/cli/src/retire-sync.ts`) and `AGENTS_MD_LINE`
 * (`packages/cli/src/commands/init-repo.ts`); `repo-rules-connector.test.ts`
 * fails when one stops matching.
 */
const HARBOR_WRITTEN_LINES: readonly RegExp[] = [
  /Team documents are in `\.claude\/docs\/`/i,
  /search Harbor with `harbor_get_knowledge`/,
];

/** The file without the lines Harbor wrote into it. */
export function withoutHarborLines(markdown: string): string {
  return markdown
    .split('\n')
    .filter(
      (line) => !HARBOR_WRITTEN_LINES.some((pattern) => pattern.test(line))
    )
    .join('\n');
}

export function sectionizeRules(
  markdown: string,
  title: string,
  documentId: string,
  logLabel = 'github-rules'
): DocumentSection[] {
  return sectionizeRulesFile(markdown, title, documentId, logLabel).sections;
}

/** One rule as the file wrote it, for an import with no model to distill it. */
interface VerbatimRule {
  /** The rule, its topic first ("Testing: run pnpm test"), markers removed. */
  text: string;
  /** The lines it came from, as /review shows the source. */
  quote: string;
}

/** Shorter than this carries no rule ("TODO", "See below"). */
const VERBATIM_RULE_MIN_CHARS = 12;

/** A bold run (double asterisks around a word) reads as the word. Underscore bold is left alone, since Python names use it. */
function withoutBold(text: string): string {
  return text.replace(/\*\*(?=\S)([^*`]+?)(?<=\S)\*\*/g, '$1');
}

/**
 * A rules file's rules as written, one per list item or paragraph, under the
 * same ceiling as the sections (`MAX_RULES_SECTIONS` of `RULES_PER_SECTION`).
 * For an import with no AI key: a rules file is already
 * imperatives addressed to an agent, so each one is filed as written (held for
 * review where the edition asks, live at once in the local edition) instead of nothing. The heading it sits under goes first, so a
 * rule keeps the topic it governs.
 */
export function rulesFileVerbatim(markdown: string): {
  rules: VerbatimRule[];
  rulesNotRead: number;
} {
  const units = toRuleUnits(stripFrontMatter(withoutHarborLines(markdown)));
  const ceiling = MAX_RULES_SECTIONS * RULES_PER_SECTION;
  const rules: VerbatimRule[] = [];
  for (const unit of units.slice(0, ceiling)) {
    const lines = unit.text.split('\n');
    // The nearest heading, not the file's title a merged unit opens with.
    const inlineHeading = [...lines]
      .reverse()
      .find((line) => ATX_HEADING.test(line.trim()));
    const topic = (inlineHeading ?? unit.heading ?? '')
      .trim()
      .replace(ATX_HEADING, '$2')
      .replace(/^\d+[.)]\s+/, '')
      .trim();
    // One line, as a rule reads in /review: a hard-wrapped or quoted rule's
    // breaks and `>` markers are layout, not words.
    const body = lines
      .filter((line) => !ATX_HEADING.test(line.trim()))
      .map((line) => line.replace(/^\s*>\s?/, '').trim())
      .filter((line) => line.length > 0)
      .join(' ')
      .replace(LIST_ITEM, '')
      .trim();
    if (body.replace(/[^\p{L}\p{N}]/gu, '').length < VERBATIM_RULE_MIN_CHARS)
      continue;
    rules.push({
      // Bold is emphasis in the file, not words: the rule reads as plain text.
      text: withoutBold(topic ? `${topic}: ${body}` : body),
      quote: unit.text.trim(),
    });
  }
  return { rules, rulesNotRead: Math.max(0, units.length - ceiling) };
}

/** A rules file's sections, and how much of the file they hold. */
interface RulesFileSections {
  sections: DocumentSection[];
  /**
   * Rule-units (a list item or a paragraph, with what hangs off it) in the
   * sections, and past `MAX_RULES_SECTIONS`, not read. A rule split across a
   * section boundary by the char ceiling counts as read.
   */
  rulesRead: number;
  rulesNotRead: number;
}

/**
 * `sectionizeRules`, with the count of what the ceiling left out, for a caller
 * that owes it to a person (`repo-rules-import.service.ts`).
 */
export function sectionizeRulesFile(
  markdown: string,
  title: string,
  documentId: string,
  logLabel = 'github-rules'
): RulesFileSections {
  const units = toRuleUnits(stripFrontMatter(withoutHarborLines(markdown)));
  if (units.length === 0) {
    return { sections: [], rulesRead: 0, rulesNotRead: 0 };
  }

  const packed: { chunk: Chunk; rules: number }[] = [];
  for (let at = 0; at < units.length; at += RULES_PER_SECTION) {
    const group = units.slice(at, at + RULES_PER_SECTION);
    const heading = sectionHeading(group);
    const opensWithHeading = ATX_HEADING.test(group[0].text.split('\n')[0]);
    packed.push({
      chunk: {
        heading,
        text: joinChunks(
          opensWithHeading || !group[0].heading ? undefined : group[0].heading,
          ...group.map((unit) => unit.text)
        ),
      },
      rules: group.length,
    });
  }

  // Cut, never folded, and by sections of rules: see `MAX_RULES_SECTIONS`.
  // Then a section over the char ceiling splits into calls; its rules are
  // counted on the first, so a call cut after it still counts them read.
  const sized = packed
    .slice(0, MAX_RULES_SECTIONS)
    .flatMap(({ chunk, rules }) =>
      applyCharCeiling(chunk).map((part, at) => ({
        chunk: part,
        rules: at === 0 ? rules : 0,
      }))
    );
  const kept = sized.slice(0, MAX_RULES_SECTION_CALLS);
  const rulesRead = kept.reduce((sum, { rules }) => sum + rules, 0);
  const rulesNotRead = units.length - rulesRead;
  if (rulesNotRead > 0) {
    logger.warn(
      `[${logLabel}] rules file exceeded the rules ceiling, the rest was not read`,
      {
        path: documentId,
        sections: packed.length,
        calls: kept.length,
        rulesRead,
        rulesNotRead,
      }
    );
  }
  return {
    sections: toSections(
      kept.map(({ chunk }) => chunk),
      title
    ),
    rulesRead,
    rulesNotRead,
  };
}
