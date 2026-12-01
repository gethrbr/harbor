// The `Added by` lens: who fed the brain, as a filter over the one list.
//
// Added by, not owner: `createdBy` is who dropped the row, `ownerId` is who
// stewards it. The options come from the rows, never from a list of people:
// most people have added nothing, and someone who has left still authored
// what they left behind.

import { authorLabel, type AtomAuthor } from "@/lib/api/atom-author";
import { displayName } from "@/lib/utils/display-name";

import type { KnowledgeRow } from "./knowledge-rows";

/** One entry in the pill - a person who has actually added something. */
export interface KnowledgeContributor {
  readonly person: AtomAuthor;
  /** How many rows in the unfiltered list they added. */
  readonly count: number;
  /** Whether this is the reader, which is what earns the top slot and `Me`. */
  readonly isSelf: boolean;
}

/**
 * Everyone who has added a row, self first and then alphabetically.
 *
 * Derived from `allRows` (the merge before any narrowing), so choosing a Space
 * or a kind never removes people from the menu.
 *
 * A contributor is not always an account here: GitHub and Slack key people by a
 * handle with no email. `AtomAuthor.id` is the identity row for those people,
 * and linking one to an account later merges the entry with that account's.
 * Rows whose person cannot be named are skipped, not grouped as `Unknown`.
 */
export function contributors(
  rows: readonly KnowledgeRow[],
  selfId: string | null,
): KnowledgeContributor[] {
  const byId = new Map<string, { person: AtomAuthor; count: number }>();

  for (const row of rows) {
    if (!row.addedBy) continue;
    const seen = byId.get(row.addedBy.id);
    if (seen) {
      seen.count += 1;
      continue;
    }
    byId.set(row.addedBy.id, { person: row.addedBy, count: 1 });
  }

  return [...byId.values()]
    .map(({ person, count }) => ({
      person,
      count,
      isSelf: person.id === selfId,
    }))
    .sort((a, b) => {
      // You are the one person on this list you look for by position rather
      // than by reading, so you are never in the middle of the alphabet.
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
      return displayName(a.person).localeCompare(displayName(b.person));
    });
}

/**
 * What the menu row and the raised pill call this person.
 *
 * `Me` rather than the reader's own name, matching how the trigger reads once
 * chosen: `Added by Me` is a sentence about the list, where your own name in
 * the toolbar reads like a byline on the page.
 */
export function contributorLabel({
  person,
  isSelf,
}: KnowledgeContributor): string {
  // `authorLabel` adds the `on GitHub` suffix for somebody with no account, so
  // an outsider never reads as an account here. `isSelf` is
  // unreachable for one of those by construction, their id is an identity row,
  // never a user id, and becomes reachable the moment somebody links them.
  return isSelf ? "Me" : authorLabel(person);
}

/**
 * Whether the pill is worth drawing at all.
 *
 * A workspace whose entire corpus came from one person has no *"which of us"*
 * question to answer, and a select with a single choice is chrome that cannot
 * change the list. But an active `?addedBy=` always keeps it on screen: the
 * control that put a narrowing in force has to be the control that lifts it,
 * even when the narrowing itself is what emptied the option list.
 */
export function showsAddedBy(
  people: readonly KnowledgeContributor[],
  addedById: string | undefined,
): boolean {
  return people.length > 1 || addedById !== undefined;
}
