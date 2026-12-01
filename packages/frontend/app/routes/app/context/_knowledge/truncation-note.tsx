// A warning made visible: *"The 100k
// truncation is a silent lie under C."*
//
// Under option A it mostly did not matter: an upload produced ≤20 distilled
// rules and rules cluster early in a document, so a cut tail cost little. Option
// C changed what the user believes - the file is now searchable by Ask, so a
// half-stored file is a file whose second half silently answers nothing. That is
// a correctness claim about a screen, not a nicety, which is why it renders on
// the row rather than in a help article.

import type { KnowledgeRow } from "./knowledge-rows";

/**
 * `Only the first 100,000 characters are stored…` - shown on a SOURCE row whose
 * body was cut at the ceiling.
 *
 * The number comes from the server (`contentTruncatedAt`), never from a
 * constant here. The ceiling is a server rule; a second copy in the frontend is
 * one that goes stale in silence the day the server raises it - which is exactly
 * how the upload ceiling and the paste ceiling became two numbers.
 */
/**
 * Characters to a page, for the Free note: the storage ceiling's own ratio
 * (500,000 characters is about 120 PDF pages).
 */
const CHARS_PER_PAGE = 4_200;

export function TruncationNote({ row }: { row: KnowledgeRow }) {
  if (row.entity.type !== "source") return null;
  const limit = row.entity.data.contentTruncatedAt;
  // Under a read cap, rule extraction read the first part only.
  const readTo = row.entity.data.contentReadTo;
  if (!limit && !readTo) return null;

  return (
    <>
      {readTo ? (
        <p className="mt-1 text-xs text-text-tertiary">
          Harbor read the first{" "}
          <span className="tabular-nums">{readTo.toLocaleString()}</span>{" "}
          characters of this file for rules, about{" "}
          {Math.round(readTo / CHARS_PER_PAGE)} pages.{" "}
          {limit
            ? "Pro reads all of what is stored."
            : "Pro reads the whole file."}
        </p>
      ) : null}
      {limit ? (
        <p className="mt-1 text-xs text-text-tertiary">
          Only the first{" "}
          <span className="tabular-nums">{limit.toLocaleString()}</span>{" "}
          characters of this file are stored. Ask and rule extraction never saw
          the rest.
        </p>
      ) : null}
    </>
  );
}
