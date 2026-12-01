// The one list, assembled client-side.
//
// Knowledge is one list with the kind as a filter value rather than a URL.
// Every row keeps its original typed entity in `entity`, so the detail drawers
// receive exactly the object they are typed against.
//
// Two endpoints return overlapping rows and neither is a superset:
// `useConventions()` includes the `alwaysInject` ones, and `useAlwaysOnRules()`
// adds the caller's own `kind: "PREFERENCE"` ones. Merging without a dedupe
// double-counts every shared always-on rule, and the budget meter is arithmetic
// over this list.

import { atomAuthor, type AtomAuthor } from "@/lib/api/atom-author";
import type { Convention } from "@/lib/api/conventions";
import type { Fact } from "@/lib/api/facts";
import type { HowToSummary } from "@/lib/api/how-tos";
import type {
  KnowledgeTree,
  KnowledgeTreeSource,
} from "@/lib/api/knowledge-tree";
import { FACT_LABEL } from "@/lib/edition-copy";

/**
 * The `Kind` filter's values.
 *
 * `RULE` / `PATTERN` / `GOTCHA` are all `Convention` rows split by their `kind`
 * column; `ALWAYS_ON` is the orthogonal one (a rule that is pinned), so it
 * wins the label when both apply.
 */
export type KnowledgeRowKind =
  | "RULE"
  | "PATTERN"
  | "GOTCHA"
  | "ALWAYS_ON"
  | "MEMORY"
  | "SOURCE"
  | "HOW_TO";

export const KNOWLEDGE_ROW_KINDS: readonly KnowledgeRowKind[] = [
  "RULE",
  "PATTERN",
  "GOTCHA",
  "ALWAYS_ON",
  "MEMORY",
  "SOURCE",
  "HOW_TO",
];

export const KIND_LABELS: Readonly<Record<KnowledgeRowKind, string>> = {
  RULE: "Rule",
  PATTERN: "Pattern",
  GOTCHA: "Gotcha",
  ALWAYS_ON: "Always-on",
  MEMORY: FACT_LABEL,
  SOURCE: "Source",
  HOW_TO: "How-to",
};

export type KnowledgeRowStatus = "ACTIVE" | "DRAFT" | "ARCHIVED";

/**
 * The original payload, kept whole. A row never flattens its entity into
 * strings, because the drawer that edits it is typed against the entity and a
 * lossy row would mean re-fetching to open one.
 */
export type KnowledgeEntity =
  | { readonly type: "convention"; readonly data: Convention }
  | { readonly type: "memory"; readonly data: Fact }
  | { readonly type: "source"; readonly data: KnowledgeTreeSource }
  | { readonly type: "howTo"; readonly data: HowToSummary };

export interface KnowledgeRow {
  /**
   * The live entity id, and the join key for the measurement columns:
   * `AtomUsageRow.entityId` is the convention or fact id.
   */
  readonly id: string;
  readonly kind: KnowledgeRowKind;
  readonly title: string;
  readonly status: KnowledgeRowStatus;
  readonly scopeLevel: "WORKSPACE" | "PROJECT";
  /**
   * The row's mirror target - `spaceIds[0]`, as the server keeps it
   * (`convention.service.ts:74`). Manage rights are still decided one Space at
   * a time, which is the only reason it survives next to the set.
   */
  readonly spaceId: string | null;
  /**
   * Every Space the row is filed in, because reach is a set on a rule
   * (`Convention.spaceIds`). The Space column and the Space filter both read
   * this, never `spaceId`, so the list agrees with the scope the drawer shows.
   *
   * A memory and a source carry one target, so theirs is that target or
   * nothing; a workspace-wide row's is empty.
   */
  readonly spaceIds: readonly string[];
  /**
   * The names for `spaceIds`, in the same order.
   *
   * May be shorter than `spaceIds`, never re-ordered: the names come off the
   * knowledge tree, which only lists Spaces this reader can read. The count is
   * taken from the ids, so the cell can say `Platform +1` without inventing
   * the second name.
   */
  readonly spaceNames: readonly string[];
  readonly createdAt: string;
  /**
   * Who fed it to the brain: the `Added by` filter's basis, and the same
   * person the drawers' `OriginBlock` names.
   *
   * The author, not the creator: a rule distilled from a merged PR was not
   * written by whoever approved it, so `atomAuthor` prefers the row's external
   * identity and falls back to `createdBy`. An author may have no Harbor
   * account.
   *
   * `null` is a real answer, not a loading state: a person we cannot name is
   * left out of the filter's options, and the row never matches a person.
   */
  readonly addedBy: AtomAuthor | null;
  /**
   * Whether this row can carry usage numbers at all, which is not the same
   * question as whether it has any.
   *
   * Sources are documents, not atoms: nothing serves them. How-tos count their
   * own opens over their whole life, which no window column can show. An
   * unmeasurable row renders ` - ` and a measurable row with no observations
   * renders `0`; collapsing them would call a rule dead weight when it was
   * simply never counted.
   */
  readonly measurable: boolean;
  /** Pre-lowercased haystack so filtering a few hundred rows never re-derives. */
  readonly search: string;
  readonly entity: KnowledgeEntity;
}

/**
 * Which of the four convention-backed kinds a row is.
 *
 * Exported for the detail drawer, so the list and the drawer answer "what is
 * this" the same way.
 */
export function conventionKind(convention: Convention): KnowledgeRowKind {
  // Pinned beats classified: a reader scanning for "what is always injected"
  // is asking a different question from "what sort of rule is this", and the
  // budget meter counts the pinned ones separately.
  if (convention.alwaysInject) return "ALWAYS_ON";
  if (convention.kind === "PATTERN") return "PATTERN";
  if (convention.kind === "GOTCHA") return "GOTCHA";
  return "RULE";
}

/**
 * The Spaces a rule is filed in, with the server's own fallback.
 *
 * `spaceIds` is optional on the wire: a row serialized before the column
 * existed carries none and only the mirror is populated. The list has to agree
 * with the panel that edits it (`rule-detail-drawer.tsx`).
 */
export function conventionTargets(convention: Convention): string[] {
  if (convention.spaceIds && convention.spaceIds.length > 0)
    return convention.spaceIds;
  return convention.spaceId ? [convention.spaceId] : [];
}

/** Names for whichever targets the reader can see - see `spaceNames`. */
function namesFor(
  ids: readonly string[],
  spaceNames: ReadonlyMap<string, string>,
): string[] {
  const named: string[] = [];
  for (const id of ids) {
    const name = spaceNames.get(id);
    if (name) named.push(name);
  }
  return named;
}

function fromConvention(
  convention: Convention,
  spaceNames: ReadonlyMap<string, string>,
): KnowledgeRow {
  const spaceIds = conventionTargets(convention);
  return {
    id: convention.id,
    kind: conventionKind(convention),
    title: convention.body,
    status: convention.status,
    scopeLevel: convention.scopeLevel,
    spaceId: convention.spaceId,
    spaceIds,
    spaceNames: namesFor(spaceIds, spaceNames),
    createdAt: convention.createdAt,
    addedBy: atomAuthor(convention.createdBy, convention.authorIdentity),
    // Every convention is measured.
    measurable: true,
    search: convention.body.toLowerCase(),
    entity: { type: "convention", data: convention },
  };
}

function fromMemory(memory: Fact): KnowledgeRow {
  return {
    id: memory.id,
    kind: "MEMORY",
    title: memory.name,
    status: memory.status,
    scopeLevel: memory.scopeLevel,
    spaceId: memory.spaceId,
    // One target, deliberately, so the set is that target or empty.
    spaceIds: memory.spaceId ? [memory.spaceId] : [],
    spaceNames: memory.space?.name ? [memory.space.name] : [],
    createdAt: memory.createdAt,
    addedBy: atomAuthor(memory.createdBy, memory.authorIdentity),
    measurable: true,
    search: `${memory.name} ${memory.description}`.toLowerCase(),
    entity: { type: "memory", data: memory },
  };
}

function fromSource(
  source: KnowledgeTreeSource,
  spaceName: string | null,
): KnowledgeRow {
  return {
    id: source.id,
    kind: "SOURCE",
    // A source's status vocabulary is ACTIVE/PAUSED/ERROR. PAUSED is what
    // Archive writes, so it is ARCHIVED here. ERROR is a source in use that
    // Harbor could not read: it stays in the default (Active) view and says
    // so at the end of its title (`SourceState`).
    status: source.status === "PAUSED" ? "ARCHIVED" : "ACTIVE",
    title: source.name,
    scopeLevel: source.scopeLevel,
    spaceId: source.spaceId,
    spaceIds: source.spaceId ? [source.spaceId] : [],
    spaceNames: spaceName ? [spaceName] : [],
    createdAt: source.createdAt,
    // The one row type whose person can be missing, see `addedBy`. A source
    // is an upload, so it has a creator and no external author.
    addedBy: atomAuthor(source.createdBy, null),
    // A document is not an atom. Nothing serves it; what gets served is the
    // rules extracted from it, which are their own rows.
    measurable: false,
    search: `${source.name} ${source.fileName ?? ""}`.toLowerCase(),
    entity: { type: "source", data: source },
  };
}

/**
 * A how-to is one more kind here rather than a list page of its own. It opens
 * on its own page, never in a drawer, because its versions and held edits are
 * what that page is for.
 */
function fromHowTo(howTo: HowToSummary): KnowledgeRow {
  return {
    id: howTo.id,
    kind: "HOW_TO",
    title: howTo.title,
    // PENDING is a first version that waits for a person: not live yet, which
    // is what DRAFT means on every other row.
    status:
      howTo.status === "PENDING"
        ? "DRAFT"
        : howTo.status === "ARCHIVED"
          ? "ARCHIVED"
          : "ACTIVE",
    scopeLevel: howTo.spaceId ? "PROJECT" : "WORKSPACE",
    spaceId: howTo.spaceId,
    spaceIds: howTo.spaceId ? [howTo.spaceId] : [],
    spaceNames: howTo.spaceName ? [howTo.spaceName] : [],
    createdAt: howTo.createdAt,
    // The last editor, the one person the summary names.
    addedBy: howTo.lastEditor
      ? {
          id: howTo.lastEditor.id,
          name: howTo.lastEditor.name,
          email: null,
          avatar: howTo.lastEditor.avatarUrl,
          external: null,
          basis: "created",
        }
      : null,
    // It counts its own opens, over its whole life, and the columns count a
    // window: its page shows the numbers. See `unmeasuredReason`.
    measurable: false,
    search: `${howTo.title} ${howTo.whenToUse}`.toLowerCase(),
    entity: { type: "howTo", data: howTo },
  };
}

export interface KnowledgeRowInputs {
  readonly conventions: readonly Convention[] | undefined;
  readonly alwaysOn: readonly Convention[] | undefined;
  readonly memories: readonly Fact[] | undefined;
  readonly tree: KnowledgeTree | undefined;
  readonly howTos?: readonly HowToSummary[] | undefined;
}

/**
 * Space id → name, over every source of names the page already holds.
 *
 * The tree is the broad one - it lists every Space this reader can read - and
 * the `space` relation each rule and memory carries is what names its own
 * mirror target BEFORE the tree lands, so the Space column is never blank on
 * the first paint of a cached list.
 */
function spaceNameLookup({
  conventions,
  alwaysOn,
  memories,
  tree,
}: KnowledgeRowInputs): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const space of tree?.spaces ?? []) names.set(space.id, space.name);
  for (const convention of conventions ?? [])
    if (convention.space) names.set(convention.space.id, convention.space.name);
  for (const rule of alwaysOn ?? [])
    if (rule.space) names.set(rule.space.id, rule.space.name);
  for (const memory of memories ?? [])
    if (memory.space) names.set(memory.space.id, memory.space.name);
  return names;
}

/**
 * The payloads → one list. Pure, so the merge is testable without a
 * QueryClient; `useKnowledgeRows` is the thin hook over it.
 *
 * Ordering is `createdAt` descending - the `Recently added` default a
 * workspace lands on until it has 30 days with sessions in them.
 */
export function buildKnowledgeRows({
  conventions,
  alwaysOn,
  memories,
  tree,
  howTos,
}: KnowledgeRowInputs): KnowledgeRow[] {
  const rows: KnowledgeRow[] = [];
  const seen = new Set<string>();
  const spaceNames = spaceNameLookup({ conventions, alwaysOn, memories, tree });

  const push = (row: KnowledgeRow): void => {
    // The dedupe that keeps the budget meter honest - see the file header.
    // Conventions come first so a shared always-on rule keeps the payload that
    // carries `space`, `owner` and `recommendation`.
    if (seen.has(row.id)) return;
    seen.add(row.id);
    rows.push(row);
  };

  for (const convention of conventions ?? [])
    push(fromConvention(convention, spaceNames));
  for (const rule of alwaysOn ?? []) push(fromConvention(rule, spaceNames));
  for (const memory of memories ?? []) push(fromMemory(memory));

  if (tree) {
    for (const source of tree.workspaceRoot.sources)
      push(fromSource(source, null));
    for (const space of tree.spaces) {
      for (const source of space.sources) push(fromSource(source, space.name));
    }
  }

  for (const howTo of howTos ?? []) push(fromHowTo(howTo));

  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** What the Space column prints for one row - see `spaceLabel`. */
export interface SpaceLabel {
  /** The visible text: a Space name, `Workspace`, or `2 Spaces` when the
   *  reader can name none of them. */
  readonly text: string;
  /** How many Spaces beyond the one `text` names - the `+N` beside it. */
  readonly extra: number;
  /**
   * Every Space this row is filed in that the reader can name - the tooltip's
   * list, `text` included, so the hover reads as a complete answer rather than
   * as a remainder.
   */
  readonly names: readonly string[];
  /** Targets `names` could not name (see `KnowledgeRow.spaceNames`). */
  readonly unnamed: number;
}

/**
 * The same answer as one sentence - *"Filed in Platform and Frontend"* for
 * the trigger's accessible name.
 *
 * Without it the button is announced as its visible text, `Platform+1`,
 * which is the one reading of this cell that is worse than the bug it fixes.
 * An Oxford-less list, matching `reach-sentence.tsx`'s phrasing for the same
 * set on the drawer side.
 */
export function spaceSentence({ names, unnamed }: SpaceLabel): string {
  const parts = [...names];
  if (unnamed > 0)
    parts.push(`${unnamed} more ${unnamed === 1 ? "Space" : "Spaces"}`);
  const spelled =
    parts.length <= 2
      ? parts.join(" and ")
      : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return `Filed in ${spelled}`;
}

/**
 * The Space cell, for a row that may be filed in more than one.
 *
 * The COUNT comes from the ids and the NAMES from what we could resolve,
 * so an unreadable Space still shows up as `+1` rather than being dropped. The
 * alternative - counting the names - is the bug this function exists to end:
 * a rule filed in two Spaces reading as if it were filed in one.
 */
export function spaceLabel(row: KnowledgeRow): SpaceLabel {
  const count = row.spaceIds.length;
  // "Filed here", never "reaches here" - a workspace row genuinely reaches
  // every Space, and naming one here would claim the opposite of what this
  // column means.
  if (count === 0)
    return { text: "Workspace", extra: 0, names: [], unnamed: 0 };

  const named = row.spaceNames;
  if (named.length === 0)
    return {
      text: count === 1 ? "1 Space" : `${count} Spaces`,
      extra: 0,
      names: [],
      unnamed: count,
    };

  return {
    text: named[0],
    extra: count - 1,
    names: named,
    unnamed: count - named.length,
  };
}
