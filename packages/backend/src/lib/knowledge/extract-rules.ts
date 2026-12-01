import {
  type ExtractedKnowledgeItem,
  extractionSystemPrompt,
  MAX_ITEMS_PER_CALL,
} from '@/lib/kg/knowledge-extraction-contract';
import {
  levenshteinSimilarity,
  normalize,
} from '@/lib/utils/string-similarity';
import { isEphemeralDirective } from '@/services/sources/distill/distill-engine';
import {
  MAX_SECTION_CHARS,
  markdownToNodes,
} from '@/services/sources/distill/sectionize';
import { groundedQuote } from '@/services/sources/quote';

import {
  type DraftReviewDeps,
  type ReviewedDrafts,
  reviewDrafts,
} from './review-drafts';

/**
 * A document's text into the rules a model finds in it, the whole document
 * read, not its first stretch.
 *
 * On a long text a model reads the start and the end far more closely than the
 * middle, and a fixed rule count treats a runbook like a chapter. So a long text
 * is read in parts, each part asked for its share of a budget that grows with
 * the text.
 *
 * Pure apart from the injected model call, so the eval runs this exact code
 * and the tests need no network.
 */

/** A part's size: the connectors' bound on one distill call's text. */
export const PART_CHARS = MAX_SECTION_CHARS;

/** The budget of a source up to 50,000 characters. */
const MIN_RULES_PER_SOURCE = 20;
/** Past 50,000 characters, one more rule per this many characters. */
const CHARS_PER_RULE = 2_500;
/** The most rules one source puts in Review, however long it is. */
const MAX_RULES_PER_SOURCE = 60;
/** The least a part is asked for, so a short part still gives its best rule. */
const MIN_RULES_PER_PART = 3;
/** Parts read at once. */
const PART_CONCURRENCY = 3;
/** Two bodies at least this close are one rule (the service's dedup line). */
export const DUPLICATE_SIMILARITY = 0.8;

/** How many rules a source of `chars` characters may hold. */
export function ruleBudget(chars: number): number {
  return Math.min(
    MAX_RULES_PER_SOURCE,
    Math.max(MIN_RULES_PER_SOURCE, Math.ceil(chars / CHARS_PER_RULE))
  );
}

/** Join `pieces` with `separator` into runs of at most `max` characters. */
function pack(
  pieces: readonly string[],
  max: number,
  separator: string
): string[] {
  const runs: string[] = [];
  let current = '';
  for (const piece of pieces) {
    if (!piece.trim()) continue;
    if (current && current.length + separator.length + piece.length > max) {
      runs.push(current);
      current = '';
    }
    current = current ? `${current}${separator}${piece}` : piece;
  }
  if (current) runs.push(current);
  return runs;
}

/** Cut `text` to pieces of at most `max`: at blank lines, then lines, then words. */
function splitToFit(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  for (const separator of ['\n\n', '\n', ' ']) {
    const pieces = text.split(separator);
    if (pieces.length > 1) {
      return pack(
        pieces.flatMap((piece) => splitToFit(piece, max)),
        max,
        separator
      );
    }
  }
  // One unbroken run, a base64 blob or a minified line: slice it.
  return Array.from({ length: Math.ceil(text.length / max) }, (_, index) =>
    text.slice(index * max, (index + 1) * max)
  );
}

/**
 * The text cut into parts of at most {@link PART_CHARS}, at its `#` and `##`
 * headings where it has them.
 *
 * The heading reader is the connectors' (`markdownToNodes`), fence-aware, so a
 * `# comment` in a shell snippet is not a heading. Their policy is not used: it
 * gives every section its own call and folds everything past the 8th section
 * into the last one, which would drop most of a long handbook. Here sections
 * are packed back together up to the part size, in order.
 */
export function documentParts(text: string): string[] {
  if (text.length <= PART_CHARS) return [text];

  const sections: string[][] = [[]];
  for (const node of markdownToNodes(text)) {
    if (node.heading !== null) {
      sections.push([`${'#'.repeat(node.heading)} ${node.text}`]);
      continue;
    }
    sections[sections.length - 1].push(node.text);
  }

  return pack(
    sections
      .map((lines) => lines.join('\n').trim())
      .flatMap((section) => splitToFit(section, PART_CHARS)),
    PART_CHARS,
    '\n\n'
  );
}

/** One model call: a system prompt and a user prompt in, items out. */
export type GenerateItems = (call: {
  systemPrompt: string;
  prompt: string;
}) => Promise<ExtractedKnowledgeItem[]>;

interface ExtractRulesInput {
  /** The whole stored text. Every quote is checked against it. */
  text: string;
  /** The source's name, shown to the model with each part. */
  name: string;
  generate: GenerateItems;
  /**
   * The rule bodies the workspace already has, newest first, read after the
   * model calls, so rules another extraction wrote meanwhile count.
   */
  loadKnownBodies: () => Promise<readonly string[]>;
  /** The draft review; absent, the drafts go to Review as the gates leave them. */
  review?: DraftReviewDeps;
}

interface ExtractedRules {
  /** At most `ruleBudget(text.length)`, rank by rank across the parts. */
  rules: ExtractedKnowledgeItem[];
  parts: number;
  /** Items the model returned, over every part. */
  returned: number;
  /** Items past the transience gate: what the quote guard was asked about. */
  lasting: number;
  droppedByQuote: number;
  /** What the review dropped and why, when it ran. */
  review?: Omit<ReviewedDrafts, 'kept'>;
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return results;
}

export async function extractRules(
  input: ExtractRulesInput
): Promise<ExtractedRules> {
  const { text, name, generate } = input;
  const parts = documentParts(text);
  const budget = ruleBudget(text.length);

  // A part's share of the budget, by its length. A one-part document is asked
  // for 20, exactly as before parts existed.
  const asked = parts.map((part) =>
    Math.min(
      MAX_ITEMS_PER_CALL,
      Math.max(
        MIN_RULES_PER_PART,
        Math.ceil((budget * part.length) / text.length)
      )
    )
  );

  // All or nothing: a part that fails fails the run, and nothing is written.
  const returned = await mapLimit(parts, PART_CONCURRENCY, (part, index) =>
    generate({
      systemPrompt: extractionSystemPrompt(asked[index]),
      prompt:
        parts.length === 1
          ? `Source: ${name}\n\nContent:\n${part}`
          : `Source: ${name} (part ${index + 1} of ${parts.length})\n\nContent:\n${part}`,
    })
  );

  let lasting = 0;
  let droppedByQuote = 0;
  const ranked = returned.map((items) => {
    // The prompt is told to skip transient directives; this is the enforced
    // gate, grounded in the quote as well as the body (the distiller's rule).
    const kept = items.filter(
      (item) => !isEphemeralDirective(item.body, item.sourceQuote)
    );
    lasting += kept.length;
    // The quote guard: a rule is kept only if the span it claims to rest on is
    // really in the document, and the quote kept is the verified part.
    const grounded = kept.flatMap((item) => {
      const quote = groundedQuote(text, item.sourceQuote);
      return quote ? [{ ...item, sourceQuote: quote }] : [];
    });
    droppedByQuote += kept.length - grounded.length;
    return grounded;
  });

  const known = await input.loadKnownBodies();
  const seen = known.map(normalize);
  const candidates: ExtractedKnowledgeItem[] = [];
  const deepest = Math.max(0, ...ranked.map((items) => items.length));

  // Rank by rank: every part's best rule before any part's second best, so a
  // budget that runs out cuts the weakest rules of the document, not its end.
  for (let rank = 0; rank < deepest; rank++) {
    for (const items of ranked) {
      const item = items[rank];
      if (!item) continue;
      const body = normalize(item.body);
      if (
        seen.some(
          (other) => levenshteinSimilarity(body, other) >= DUPLICATE_SIMILARITY
        )
      ) {
        continue;
      }
      seen.push(body);
      candidates.push(item);
    }
  }

  // Drop what a person would only dismiss BEFORE the budget, so the
  // budget is spent on drafts worth reading.
  const reviewed = input.review
    ? await reviewDrafts({
        drafts: candidates,
        text,
        name,
        known,
        ...input.review,
      })
    : undefined;
  const rules = (reviewed?.kept ?? candidates).slice(0, budget);

  return {
    rules,
    parts: parts.length,
    returned: returned.reduce((sum, items) => sum + items.length, 0),
    lasting,
    droppedByQuote,
    review: reviewed && {
      dropped: reviewed.dropped,
      failedBatches: reviewed.failedBatches,
      embedded: reviewed.embedded,
      errors: reviewed.errors,
    },
  };
}
