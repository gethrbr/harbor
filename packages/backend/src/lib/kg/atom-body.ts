// The text that becomes an atom's body.
//
// Both rules here are write-time, and no ranker can repair a bad body, because
// the body is the corpus: BM25 indexes it, the embedder vectorises it and the
// renderer prints it verbatim.
//
//   - A cut body ends on a sentence or word boundary with a marker, so a model
//     does not read a fragment as the whole rule.
//   - The chunker never makes a chunk that is only headings, so a document's
//     H1 is never served as a fact.

import { KG_LIMITS } from '@/lib/types/knowledge-graph';

/** Appended to a body that was cut, so a reader knows the fact continues. */
export const TRUNCATION_MARKER = ' …';

/** A sentence end (optionally closed by a quote or bracket) or a line break. */
const SENTENCE_END = /[.!?]["')\]]?(?=\s)|\n/g;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Cut `text` to at most `max` characters and mark the cut.
 *
 * Prefers the last sentence end, falls back to the last word boundary, and only
 * hard-cuts a run with neither. A boundary in the front half of the budget is
 * skipped, because cutting there would throw away more than a mid-word cut
 * loses. Text that already fits comes back unchanged, so re-upserting a short
 * body writes exactly what it wrote before.
 */
export function truncateAtomBody(
  text: string,
  max: number = KG_LIMITS.MAX_BODY_CHARS
): string {
  if (text.length <= max) return text;

  const room = max - TRUNCATION_MARKER.length;
  const floor = Math.floor(room / 2);
  // One character past `room`, so a period sitting exactly at the edge can see
  // the space after it.
  const head = text.slice(0, room + 1);

  let sentenceEnd = -1;
  SENTENCE_END.lastIndex = 0;
  for (
    let match = SENTENCE_END.exec(head);
    match;
    match = SENTENCE_END.exec(head)
  ) {
    const end = match.index + match[0].length;
    if (end <= room) sentenceEnd = end;
  }

  let wordEnd = -1;
  for (let i = room; i > 0; i--) {
    if (/\s/.test(head[i] ?? '')) {
      wordEnd = i;
      break;
    }
  }

  let cut =
    sentenceEnd >= floor ? sentenceEnd : wordEnd >= floor ? wordEnd : room;
  // Half an emoji is not a character: never end on a lone high surrogate.
  if (isHighSurrogate(text.charCodeAt(cut - 1))) cut -= 1;
  return `${text.slice(0, cut).replace(/\s+$/, '')}${TRUNCATION_MARKER}`;
}

/** One chunk of a memory file, and the slot its atom id is numbered by. */
interface MemoryChunk {
  readonly text: string;
  /**
   * The slot the chunker gave this text. Atom ids are
   * `ka_mem_<fileHash>_<index>`, and citation history and usage suppression key
   * on the id, so a heading that is not a chunk leaves its slot empty.
   * Renumbering would hand the next section the history of the heading before
   * it.
   */
  readonly index: number;
}

/** Markdown headings and blank lines only: a subject line, not a fact. */
function isHeadingOnly(text: string): boolean {
  return text.split('\n').every((line) => {
    const trimmed = line.trim();
    return trimmed === '' || /^#{1,6}\s/.test(trimmed);
  });
}

/**
 * Split a memory file into chunks: one per `## ` section, with a section longer
 * than `MAX_BODY_CHARS` packed paragraph by paragraph. The section and
 * paragraph boundaries are the ones the chunker uses.
 *
 * A piece that is only headings is never a chunk. A
 * title above the first section is carried into the first chunk when the two
 * fit together; any other heading is dropped. A title is never carried at the
 * cost of a section's tail, since the write-time cut would take the section's
 * last sentence to make room for it.
 */
export function chunkMemoryFile(content: string): MemoryChunk[] {
  const max = KG_LIMITS.MAX_BODY_CHARS;
  const min = KG_LIMITS.MIN_BODY_CHARS;

  let text = content;
  const frontmatter = text.match(/^---\n[\s\S]*?\n---\n/);
  if (frontmatter) {
    text = text.slice(frontmatter[0].length);
  }

  const chunks: MemoryChunk[] = [];
  let slot = 0;
  let title = '';

  // Slots count what the length floor kept, because the floor runs before
  // numbering: a heading under MIN_BODY_CHARS gets no slot to leave empty.
  const drop = (heading: string): void => {
    if (heading.trim().length >= min) slot += 1;
  };
  const emit = (piece: string): void => {
    const body = piece.trim();
    if (body.length < min) return;
    const titled = title ? `${title}\n\n${body}` : body;
    chunks.push({ text: titled.length <= max ? titled : body, index: slot });
    slot += 1;
    title = '';
  };
  const place = (piece: string): void => {
    if (isHeadingOnly(piece)) drop(piece);
    else emit(piece);
  };

  text.split(/\n## /).forEach((raw, i) => {
    const section = i === 0 ? raw : `## ${raw}`;
    if (section.length <= max) {
      if (i === 0 && isHeadingOnly(section)) title = section.trim();
      place(section);
      return;
    }
    let current = '';
    for (const para of section.split('\n\n')) {
      if (current.length + para.length + 2 > max && current.length > 0) {
        place(current);
        current = para;
      } else {
        current = current ? `${current}\n\n${para}` : para;
      }
    }
    if (current.trim()) place(current);
  });

  return chunks;
}
