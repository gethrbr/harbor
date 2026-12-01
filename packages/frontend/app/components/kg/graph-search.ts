/**
 * The Graph's search: which atoms match, best first, and which one Enter opens.
 *
 * Words under two letters are ignored, one word needs one hit, and several
 * words need at least half the best match's hits (two minimum), so a long
 * query narrows instead of lighting every atom that shares a "the".
 */
import type { KgAtom } from "@/lib/api/kg";

/** The ids of the atoms `query` matches, most words matched first. */
export function rankSearchMatches(
  atoms: readonly KgAtom[],
  query: string,
): string[] {
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length >= 2);
  if (words.length === 0) return [];

  const scored: Array<{ id: string; hits: number }> = [];
  for (const atom of atoms) {
    const searchable = `${atom.body?.toLowerCase() ?? ""} ${atom.tags?.join(" ").toLowerCase() ?? ""} ${atom.issueId?.toLowerCase() ?? ""}`;
    let hits = 0;
    for (const word of words) {
      if (searchable.includes(word)) hits++;
    }
    if (hits > 0) scored.push({ id: atom.id, hits });
  }
  if (scored.length === 0) return [];

  const maxHits = Math.max(...scored.map((entry) => entry.hits));
  const minRequired =
    words.length === 1 ? 1 : Math.max(2, Math.ceil(maxHits * 0.5));
  // `sort` is stable, so atoms with as many hits keep the graph's own order.
  return scored
    .filter((entry) => entry.hits >= minRequired)
    .sort((a, b) => b.hits - a.hits)
    .map((entry) => entry.id);
}

/**
 * What Enter opens: the best match, or the one after the match already open,
 * so pressing Enter again walks the matches and wraps at the end.
 */
export function nextSearchMatch(
  matches: readonly string[],
  openId: string | null,
): string | null {
  if (matches.length === 0) return null;
  const at = openId === null ? -1 : matches.indexOf(openId);
  return matches[(at + 1) % matches.length];
}
