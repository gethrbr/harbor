import type {
  ExtractedSlide,
  IsolatedExtractionByKind,
} from '@/lib/utils/isolated-extraction';

/**
 * Spreadsheets and decks as Markdown a knowledge source can be built from: a
 * `##` heading per sheet or slide, so a long one is read in parts at those
 * headings (`extract-rules.ts`), and the words in the order a person reads
 * them.
 */

type Sheet = IsolatedExtractionByKind['xlsx']['sheets'][number];

function cellText(cell: unknown): string {
  if (cell === null || cell === undefined) return '';
  if (cell instanceof Date) return cell.toISOString().slice(0, 10);
  return String(cell).replace(/\s+/g, ' ').trim();
}

/**
 * Each sheet as `## <name>`, then one `cell | cell` line per row. Empty rows
 * and the empty cells that trail a row go; an empty cell inside a row stays,
 * so a column keeps its place.
 */
export function sheetsToText(sheets: readonly Sheet[]): string {
  return sheets
    .map((sheet) => {
      const rows = sheet.rows
        // `Array.from`, not `.map`: a sheet row is a sparse array.
        .map((row) => Array.from(row, cellText))
        .map((cells) => {
          let end = cells.length;
          while (end > 0 && cells[end - 1] === '') end--;
          return cells.slice(0, end).join(' | ');
        })
        .filter(Boolean);
      return rows.length > 0 ? `## ${sheet.name}\n\n${rows.join('\n')}` : '';
    })
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Each slide as `## Slide N: <title>`, its text, then its speaker notes. A
 * slide with no words at all (a picture) is left out, so a deck of pictures
 * reads as empty and is refused, rather than handed to a model as headings.
 */
export function slidesToText(slides: readonly ExtractedSlide[]): string {
  return slides
    .map((slide, index) => {
      if (!slide.title && slide.text.length === 0 && slide.notes.length === 0) {
        return '';
      }
      const heading = slide.title
        ? `## Slide ${index + 1}: ${slide.title}`
        : `## Slide ${index + 1}`;
      const notes =
        slide.notes.length > 0 ? `Notes: ${slide.notes.join('\n')}` : '';
      return [heading, slide.text.join('\n'), notes]
        .filter(Boolean)
        .join('\n\n');
    })
    .filter(Boolean)
    .join('\n\n');
}
