/**
 * Notes that say the same thing: "6 notes say the same thing about git
 * stash". Built from the lines the map already draws (`knowledge-links.ts`):
 * two rows joined by `double` (an open finding), `same-words` or `similar`
 * (most of their meaningful words, IDF weighted) are copies of one note. The
 * copies of a copy join too, so each group is everything joined that way.
 *
 * Memory filters to them ("Same as another"), keeps each group's rows
 * together, and the rule panel offers "Keep this one", which removes the
 * rest through the same write (and Undo) as Remove. Needs you has the
 * server's own version for rules every agent reads twice (`double`).
 */
import type { KnowledgeItemView } from "@/lib/api/knowledge-contract";

import type { KnowledgeLink, LinkKind } from "./knowledge-links";

/** The kinds of line that mean "the same note again". */
export const SAME_KINDS: ReadonlySet<LinkKind> = new Set([
  "double",
  "same-words",
  "similar",
]);

export interface SameGroups {
  /** Each row in a group, to its group's rows (itself included), in `among` order. */
  byRow: ReadonlyMap<string, readonly string[]>;
  /** Every group of two or more, in `among` order of their first row. */
  groups: readonly (readonly string[])[];
}

/** The groups of rows that say the same thing, among `among` (the rows in view). */
export function sameGroups(
  links: readonly KnowledgeLink[],
  among: readonly string[],
): SameGroups {
  const inView = new Set(among);
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while ((parent.get(root) ?? root) !== root) root = parent.get(root) ?? root;
    // Every step points straight at the root next time.
    let at = id;
    while (at !== root) {
      const up = parent.get(at) ?? root;
      parent.set(at, root);
      at = up;
    }
    return root;
  };
  for (const link of links) {
    if (!SAME_KINDS.has(link.kind)) continue;
    if (!inView.has(link.source) || !inView.has(link.target)) continue;
    if (!parent.has(link.source)) parent.set(link.source, link.source);
    if (!parent.has(link.target)) parent.set(link.target, link.target);
    const a = find(link.source);
    const b = find(link.target);
    if (a !== b) parent.set(a, b);
  }
  const byRoot = new Map<string, string[]>();
  for (const id of among) {
    if (!parent.has(id)) continue;
    const root = find(id);
    byRoot.set(root, [...(byRoot.get(root) ?? []), id]);
  }
  const groups = [...byRoot.values()].filter((g) => g.length > 1);
  const byRow = new Map<string, readonly string[]>();
  for (const group of groups) for (const id of group) byRow.set(id, group);
  return { byRow, groups };
}

/**
 * The rows with each group's members side by side, where its first member
 * was, so a person sees the copies together. Rows in no group are left out.
 */
export function sameOrder<T extends { id: string }>(
  rows: readonly T[],
  same: SameGroups,
): T[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const placed = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const group = same.byRow.get(row.id);
    if (!group || placed.has(row.id)) continue;
    for (const id of group) {
      const member = byId.get(id);
      if (member && !placed.has(id)) {
        out.push(member);
        placed.add(id);
      }
    }
  }
  return out;
}

/** Words as Harbor compares them: trimmed, one space, any case (the server's `normalizeRule`). */
const sameText = (text: string): string =>
  text.trim().replace(/\s+/g, " ").toLowerCase();

const copyKey = (repoId: string | null, text: string): string =>
  `${repoId ?? ""}\u0000${sameText(text)}`;

/** Each Harbor rule's project and words, so a note's copy in Harbor is found. */
export function harborCopies(
  items: readonly Pick<KnowledgeItemView, "source" | "repoId" | "text">[],
): ReadonlySet<string> {
  return new Set(
    items
      .filter((i) => i.source.kind === "harbor")
      .map((i) => copyKey(i.repoId, i.text)),
  );
}

/**
 * A note whose words Harbor keeps as a rule in its project ("Make this a
 * rule for every agent" made it): every agent has it, though only its own
 * agent reads the note. The copy says what the note says (`said`); a copy
 * made before that carried only the note's title.
 */
export function inHarbor(
  note: Pick<KnowledgeItemView, "source" | "repoId" | "text" | "said">,
  copies: ReadonlySet<string>,
): boolean {
  return (
    (note.source.kind === "claude-memory" ||
      note.source.kind === "codex-memory") &&
    (copies.has(copyKey(note.repoId, note.said ?? note.text)) ||
      copies.has(copyKey(note.repoId, note.text)))
  );
}
