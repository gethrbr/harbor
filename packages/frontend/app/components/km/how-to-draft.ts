/**
 * The words a "Save as how-to" form opens with, taken from a chat: your
 * message, or an agent's reply. The steps are the words as they were; the
 * title is their first line, made short and plain. When to use it is left for
 * the person, since only they know when the job comes up.
 */
import { HOW_TO_LIMITS } from "@/lib/api/how-tos";

export interface HowToDraft {
  title: string;
  whenToUse: string;
  body: string;
}

/** How long a title taken from a first line may be before it is cut at a word. */
const DRAFT_TITLE_CHARS = 80;

/** One line without its Markdown: list marks, headings, quotes, emphasis, code ticks, links. */
function plainLine(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** `text` cut to `max` characters at the last whole word, without a trailing mark. */
function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  const words = lastSpace > max / 2 ? cut.slice(0, lastSpace) : cut;
  return words.replace(/[\s,;:.!?-]+$/, "");
}

/** The form's first words, from one message in a chat. */
export function howToDraftFrom(text: string): HowToDraft {
  const words = text.replace(/\[Image #\d+\][ \t]?/g, "").trim();
  const firstLine =
    words
      .split("\n")
      .map(plainLine)
      .find((line) => line !== "") ?? "";
  return {
    title: cutAtWord(firstLine, DRAFT_TITLE_CHARS),
    whenToUse: "",
    body: words.slice(0, HOW_TO_LIMITS.body.max),
  };
}
