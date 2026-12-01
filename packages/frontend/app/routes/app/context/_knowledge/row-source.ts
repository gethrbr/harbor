// The `Source` lens: where each row on the one list came from, as one label.
//
// The words are `/review`'s. `originOf` in `recommendations.tsx` names a
// proposal's origin, and a rule that reads "Notion" in the queue has to read
// "Notion" here, so the two menus share one vocabulary. The labels double as
// the `?source=` value on both pages.
//
// This duplicates `originOf` because that function reads a whole
// `Recommendation`, which this list never has. `proposalSource` below is its
// recommendation branch restated over the two columns the list endpoints carry
// (`sourceType`, `capturedBy`); `UPLOADED_FILES` and `RECORDED_BY_HAND` are its
// draft branch.

import { sourceLabel } from "@/lib/api/atom-author";
import type { Convention } from "@/lib/api/conventions";
import type { Fact } from "@/lib/api/facts";
import type { RecommendationSourceType } from "@/lib/api/recommendations";

import type { KnowledgeRow } from "./knowledge-rows";

/** `/review`'s word for a row nobody imported, uploaded or captured. */
export const RECORDED_BY_HAND = "recorded by hand";

/**
 * `/review`'s word for a rule read out of a document, and so the word for the
 * document too, a link included: a document and the rules it produced belong
 * under one pick. Renaming it is a change to both pages at once.
 */
export const UPLOADED_FILES = "uploaded files";

/** A `ConventionSource.IMPORTED` row with no proposal behind it. */
export const IMPORTED = "imported";

/** The two proposal columns the list endpoints carry. See `proposalSource`. */
interface ProposalOrigin {
  /** Optional: a client running ahead of the server sees no such field. */
  readonly sourceType?: RecommendationSourceType | null;
  readonly capturedBy: string | null;
}

/** `Recommendation.capturedBy` on every connector proposal: `notion-connector`. */
const CONNECTOR_CAPTURED_BY_SUFFIX = "-connector";

/**
 * Where a proposal came from, in `originOf`'s words.
 *
 * `capturedBy` stands in for `provenance.connectorId`, which is what
 * `originOf` reads first. The list endpoints do not ship `provenance` (a JSON
 * blob carrying the quote), and `connector-ingestion.service.ts` stamps
 * `<source>-connector` on every proposal it writes, so the two name the same
 * connector. That is also what tells GitHub from GitLab, which share
 * `PR_REVIEW`.
 */
function proposalSource(origin: ProposalOrigin): string {
  const connectorId = origin.capturedBy?.endsWith(CONNECTOR_CAPTURED_BY_SUFFIX)
    ? origin.capturedBy.slice(0, -CONNECTOR_CAPTURED_BY_SUFFIX.length)
    : undefined;
  // A connector this client's registry has not caught up with reads as its
  // raw id, the way `sourceLabel` names an author's source, never as typed in.
  if (connectorId) return sourceLabel(connectorId);
  switch (origin.sourceType) {
    case "EMAIL":
      return "email";
    case "CALENDAR":
      return "calendar";
    case "TRANSCRIPT":
      return "transcript";
    case "PR_REVIEW":
      return "PR review";
    case "TASK":
      return "tasks";
    case "CHAT":
      return "chat";
    default:
      return RECORDED_BY_HAND;
  }
}

function conventionSource(convention: Convention): string {
  if (convention.knowledgeSource) return UPLOADED_FILES;
  if (convention.recommendation)
    return proposalSource(convention.recommendation);
  // A rule whose proposal was cleared (`SetNull`) still knows which connector
  // its author was keyed by.
  if (convention.authorIdentity)
    return sourceLabel(convention.authorIdentity.source);
  return convention.source === "IMPORTED" ? IMPORTED : RECORDED_BY_HAND;
}

function memorySource(memory: Fact): string {
  if (memory.recommendation) return proposalSource(memory.recommendation);
  if (memory.authorIdentity) return sourceLabel(memory.authorIdentity.source);
  return memory.source === "IMPORTED" ? IMPORTED : RECORDED_BY_HAND;
}

/**
 * One row's origin label, read off the entity it carries, or null for a
 * how-to.
 *
 * A how-to has no origin in `/review`'s sense: it is a page agents and people
 * both edit, and `/review` drops a held how-to the moment a source is picked
 * (`heldHowToMatchesReview`). Null does the same here, and keeps an "unknown"
 * entry out of the menu.
 */
export function rowSource(row: KnowledgeRow): string | null {
  switch (row.entity.type) {
    case "convention":
      return conventionSource(row.entity.data);
    case "memory":
      return memorySource(row.entity.data);
    case "source":
      return UPLOADED_FILES;
    case "howTo":
      return null;
  }
}

/** One entry in the `Source ▾` menu. */
export interface KnowledgeSourceOption {
  readonly label: string;
  /** Rows every OTHER lens lets through: what picking it lands on. */
  readonly count: number;
}

/**
 * The menu's options: every origin in the unfiltered merge, each counted over
 * `narrowed`, the rows every other lens admits.
 *
 * Options and order come from `allRows`, counts from `narrowed`, which is
 * the line `Kind ▾` and `Added by ▾` already draw: a menu whose own entries
 * vanish or reshuffle as the other pills move cannot be walked back without
 * clearing them. Most populated first, as on `/review`.
 */
export function knowledgeSources(
  allRows: readonly KnowledgeRow[],
  narrowed: readonly KnowledgeRow[],
): KnowledgeSourceOption[] {
  const total = new Map<string, number>();
  for (const row of allRows) {
    const label = rowSource(row);
    if (label !== null) total.set(label, (total.get(label) ?? 0) + 1);
  }
  const counted = new Map<string, number>();
  for (const row of narrowed) {
    const label = rowSource(row);
    if (label !== null) counted.set(label, (counted.get(label) ?? 0) + 1);
  }
  return [...total.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([label]) => ({ label, count: counted.get(label) ?? 0 }));
}

/**
 * Whether the pill is worth drawing, by `showsAddedBy`'s rule: one origin is a
 * menu that cannot change the list, and an active `?source=` keeps it on
 * screen so the control that narrowed the list is the one that lifts it.
 */
export function showsSource(
  options: readonly KnowledgeSourceOption[],
  source: string | undefined,
): boolean {
  return options.length > 1 || source !== undefined;
}
