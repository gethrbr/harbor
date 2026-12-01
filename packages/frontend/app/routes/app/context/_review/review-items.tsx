// The review inbox rows: their shapes, how each queue becomes one, and how they group and stack.
import { type ComponentType } from "react";

import { Calendar, FileText, Mail } from "lucide-react";

import { atomAuthor, writingAuthor } from "@/lib/api/atom-author";
import {
  type Convention,
  type ConventionKind,
  type ContextScopeLevel,
} from "@/lib/api/conventions";
import { type Fact } from "@/lib/api/facts";
import type { HeldHowToEdit } from "@/lib/api/how-tos";
import {
  type HowToRevisionTarget,
  type InboxBatchInput,
  type InboxBatchTargets,
  type ScopedTarget,
} from "@/lib/api/inbox-batch";
import { type Recommendation } from "@/lib/api/recommendations";
import { LEARNING_BODY_MAX_LENGTH } from "@/lib/constants";
import { FACTS_MENU_LABEL } from "@/lib/edition-copy";

import { agentPrOrigin } from "./agent-pr-origin";
import { heldHowToKey, heldHowToMoveTo } from "./held-how-to-rows";
import {
  buildSearchText,
  type ReviewFacts,
  type ReviewKindFilter,
} from "./review-filters";
import { repoLabel, rulesFileLabel } from "./row-meta";
import { type ScopeOverride } from "./row-scope-picker";
import { stackLookAlikes, suggestionLookAlike } from "./stack-look-alikes";
import type { BadgeKind } from "../_knowledge/kind-visuals";
import { KIND_LABELS as KNOWLEDGE_KIND_LABELS } from "../_knowledge/knowledge-rows";

// The learning body is stored full-length (the body columns are `Text`). The
// limit matches the record_learning content ceiling (MAX_CONTENT_CHARS), so the
// page never trims the rule or decision text the agent captured.
export const LEARNING_BODY_MAX = LEARNING_BODY_MAX_LENGTH;
/** The shortest edited body Approve commits; shorter writes a blank-ish atom. */
export const EDITED_BODY_MIN = 5;

/**
 * The window a batch waits in before it is written - the same 10 s the single
 * row's deferred approve on `/brain` uses (`_overview/pending-approval.tsx`).
 *
 * The timer lives HERE, at page level, not in the row. The row's version
 * survives only because a `setTimeout` closure outlives the component that made
 * it and because the invalidation sits in the mutation's own `onSuccess` rather
 * than in a per-call one. A batch hides every row it is about to write, so the
 * rows that own the timer are exactly the rows that unmount - a per-row timer
 * would be relying on that accident N times over.
 */
export const UNDO_WINDOW_MS = 10_000;

// The kind filter, the `Source ▾` sentinel, the sorts and the page size all
// live in `_review/review-filters.ts` - the rules for *which rows, in what
// order* are pure and tested there rather than tangled into this render tree.

export const NO_KEYS: ReadonlySet<string> = new Set<string>();

// A lucide glyph or a branded integration SVG - both render from a single
// `className`, so the leading-icon slot can swap a kind glyph for a connector
// logo without special-casing the call site.
type IconComponent = ComponentType<{ className?: string }>;

export interface InboxItemBase {
  key: string;
  kind: "RULE" | "MEMORY";
  headline: string;
  subtitle: string | null;
  /** The whole sentence of where it came from; the open row prints it. */
  provenance: string;
  /**
   * The same thing as one value for the From column: who wrote it, or the
   * source when no person is on record, with the connector's logo when there
   * is one. `provenance` is its `title`, so the sentence is a hover away.
   */
  from: RowFrom;
  contributorCount: number;
  /**
   * The Space column's value: a Space's name, "Workspace", or a fan-out's
   * "Platform +4". No "Space:" prefix since the head names the column.
   */
  scopeLabel: string | null;
  createdAt: string;
  /**
   * the day the proposed rule stops being true, as
   * `YYYY-MM-DD`. On the meta line because it changes what Approve means: a
   * rule that retires itself on Thursday is a smaller thing to say yes to.
   * Absent on the kinds that cannot carry one.
   */
  expiresOn?: string | null;
  /**
   * the day the source said it, as `YYYY-MM-DD`, when
   * that is not the day Harbor read it. A 12-month import puts a nine-month-old
   * decision in the queue looking as fresh as this morning's, and the age at
   * the end of the line is the age of the row. Absent when the two agree.
   */
  writtenOn?: string | null;
  /**
   * The lowercased haystack `?q=` matches, built once here
   * because only the normalizer can see the row's underlying payload. The four
   * families keep their text in four different shapes (`body` · `name` +
   * `description` + `content`), and a search that read the rendered headline
   * alone would miss the body of every collapsed row.
   */
  search: string;
}

export interface RowFrom {
  label: string;
  icon: IconComponent | null;
}

export type InboxItem = InboxItemBase &
  (
    | { source: "recommendation"; recommendation: Recommendation }
    | { source: "draft-convention"; convention: Convention }
    | { source: "draft-memory"; memory: Fact }
  );

// The editable projection of an inbox row, used by the inline accordion editor.
// `body` drives convention-shaped rows (rule/pattern/gotcha/preference); the
// name/description/content trio drives memory rows. Scope
// is shared by both. Approve commits whichever subset matches the row's shape.
export interface EditableValues {
  body: string;
  name: string;
  description: string;
  content: string;
  scopeLevel: ContextScopeLevel;
  spaceId: string;
}

// The "Rule" sub-kinds plus the Memory bucket.
type LearningKind = "CONVENTION" | "PATTERN" | "GOTCHA" | "MEMORY";

/**
 * A kind is shown the way /knowledge shows it: the badge, its glyph and its
 * label all come from `_knowledge/`, so a rule looks the same on both pages.
 */
export const KIND_META: Record<
  LearningKind,
  { badge: BadgeKind; label: string }
> = {
  CONVENTION: { badge: "RULE", label: KNOWLEDGE_KIND_LABELS.RULE },
  PATTERN: { badge: "PATTERN", label: KNOWLEDGE_KIND_LABELS.PATTERN },
  GOTCHA: { badge: "GOTCHA", label: KNOWLEDGE_KIND_LABELS.GOTCHA },
  MEMORY: { badge: "MEMORY", label: KNOWLEDGE_KIND_LABELS.MEMORY },
};

/** The Kind menu's choices, after "All kinds", in the queue's own buckets. */
export const REVIEW_KIND_OPTIONS: ReadonlyArray<
  readonly [Exclude<ReviewKindFilter, "ALL">, string]
> = [
  ["RULE", "Rules"],
  ["MEMORY", FACTS_MENU_LABEL],
  ["CONFLICT", "Conflicts"],
  ["HOW_TO", "How-tos"],
];

// Connector-sourced recommendations carry a source permalink and a proposed
// scope; the row shows a branded logo and an "Open in <source>" link.
// `CONNECTOR_REGISTRY` declares them, and `connectorForRecommendation` tells
// GitHub from GitLab (both stamp `PR_REVIEW`). Email, calendar and transcript
// sources have no `/sources` row, so they keep a local entry here.
const NON_CONNECTOR_SOURCE_META: Partial<
  Record<
    NonNullable<Recommendation["sourceType"]>,
    { label: string; icon: IconComponent }
  >
> = {
  EMAIL: { label: "email", icon: Mail },
  CALENDAR: { label: "calendar", icon: Calendar },
  TRANSCRIPT: { label: "transcript", icon: FileText },
};

function connectorSourceMeta(
  rec: Recommendation,
): { label: string; icon: IconComponent } | null {
  return rec.sourceType
    ? (NON_CONNECTOR_SOURCE_META[rec.sourceType] ?? null)
    : null;
}

// A row is connector-sourced (Slack/email/…) only when it's a recommendation
// carrying a known connector sourceType - drafts never are.
export function connectorMetaOf(
  item: InboxItem,
): { label: string; icon: IconComponent } | null {
  return item.source === "recommendation"
    ? connectorSourceMeta(item.recommendation)
    : null;
}

/**
 * Where a row came from, as one filterable label.
 *
 * Origin is a filter over the one render tree (chips, then `Select all`, then
 * Approve). `groupRows` collapses by `sourceId`, which is a different thing:
 * one learning fanned out to N Spaces.
 */
export function originOf(item: InboxItem): string {
  if (item.source === "recommendation") {
    const connector = connectorSourceMeta(item.recommendation);
    if (connector) return connector.label;
    switch (item.recommendation.sourceType) {
      // Unreachable while source control is in `CONNECTOR_REGISTRY`: a
      // PR_REVIEW row resolves to GitHub or GitLab above, which is also
      // what the row's own logo and provenance line say. Kept as the honest
      // fallback rather than letting it drop to "recorded by hand" if that
      // registry entry ever moves.
      case "PR_REVIEW":
        return "PR review";
      case "TASK":
        return "tasks";
      case "CHAT":
        return "chat";
      default:
        return "recorded by hand";
    }
  }
  if (item.source === "draft-convention" && item.convention.knowledgeSource) {
    return "uploaded files";
  }
  return "recorded by hand";
}

// Resolve a row's display kind from its underlying payload (recommendations
// carry the precise type; drafts fall back to their bucket, except convention
// drafts which preserve their captured sub-kind).
/**
 * Wire kind to display kind. It is a map rather than a cast so that widening
 * the wire type fails to compile. The database's `FACT` is spelled
 * `MEMORY` in this file's display union, and a cast would resolve it to a
 * `KIND_META` key that does not exist.
 */
const CONVENTION_KIND_DISPLAY: Record<ConventionKind, LearningKind> = {
  CONVENTION: "CONVENTION",
  PATTERN: "PATTERN",
  GOTCHA: "GOTCHA",
  FACT: "MEMORY",
};

export function displayKindOf(item: InboxItem): LearningKind {
  if (item.source === "recommendation") {
    // No cast: narrowing `FACT` out of `RecommendationType` leaves
    // exactly the four names this file's union also carries, so the compiler
    // proves the mapping instead of being told to trust it.
    return item.recommendation.type === "FACT"
      ? "MEMORY"
      : item.recommendation.type;
  }
  if (item.source === "draft-convention") {
    return CONVENTION_KIND_DISPLAY[item.convention.kind ?? "CONVENTION"];
  }
  return "MEMORY";
}

// Convention-shaped rows edit a single `body`; memory rows
// edit name/description/content. This drives both the inline editor fields and
// the approve payload shape.
export function isBodyShape(item: InboxItem): boolean {
  if (item.source === "recommendation") {
    const rec = item.recommendation;
    const t = rec.type;
    // A memory an agent captured (`record_learning`) has no Fact row until
    // approve mints one from `body`, so that one sentence is all there is to
    // edit. Seeding name/description/content from the missing row opened the
    // editor with three empty fields.
    return (
      t === "CONVENTION" ||
      t === "PATTERN" ||
      t === "GOTCHA" ||
      (t === "FACT" && !rec.fact)
    );
  }
  return item.source === "draft-convention";
}

// Seed the inline editor from a row's underlying payload so expanding shows the
// full, editable text (recommendations carry scope on the row; drafts carry it
// on their entity).
export function initialEditable(
  item: InboxItem,
  // A scope the row's `Space ▾` already set. Seeded here so a row that unmounts
  // (a filter switch) and comes back does not re-open its editor showing the
  // captured scope while the batch would write the chosen one.
  override?: ScopeOverride,
): EditableValues {
  const seeded = (values: EditableValues): EditableValues =>
    override
      ? {
          ...values,
          scopeLevel: override.scopeLevel,
          spaceId: override.spaceId ?? "",
        }
      : values;
  const base = {
    body: "",
    name: "",
    description: "",
    content: "",
    spaceId: "",
  };
  if (item.source === "recommendation") {
    const rec = item.recommendation;
    const entity = rec.fact;
    return seeded({
      ...base,
      body: rec.body ?? "",
      name: entity?.name ?? "",
      description: entity?.description ?? "",
      content: entity?.content ?? "",
      scopeLevel: (rec.scopeLevel ??
        entity?.scopeLevel ??
        "WORKSPACE") as ContextScopeLevel,
      spaceId: rec.spaceId ?? "",
    });
  }
  if (item.source === "draft-convention") {
    const c = item.convention;
    return seeded({
      ...base,
      body: c.body ?? "",
      scopeLevel: c.scopeLevel,
      spaceId: c.spaceId ?? "",
    });
  }
  const entity = item.memory;
  return seeded({
    ...base,
    name: entity.name,
    description: entity.description ?? "",
    content: entity.content,
    scopeLevel: entity.scopeLevel,
    spaceId: entity.spaceId ?? "",
  });
}

type RecInboxItem = Extract<InboxItem, { source: "recommendation" }>;

// A render unit: one inbox row. `recIds` carries the recommendation id(s) the
// row's Approve/Dismiss act on (a Space fan-out collapses to >1); `groupCount`
// drives the "Approve all" / "+N Spaces" affordances.
export interface RenderRow {
  item: InboxItem;
  recIds: string[];
  groupCount: number;
  /**
   * The rows a look-alike stack folded into this one, newest first
   * (`stackRows`). Absent on every row that is not a stack.
   */
  stacked?: RenderRow[];
  /**
   * The row that a row of an unstacked stack sorts as, so "Review one by one"
   * opens the stack where it stood instead of scattering its rows.
   */
  sortAs?: RenderRow;
}

/**
 * The five facts the narrowing and ordering rules read, projected off a row.
 *
 * This is the whole seam between the page and `_review/review-filters.ts`.
 * Four of the five are columns the normalizers already carry; `origin` is
 * derived here because `originOf` needs this file's connector registry.
 */
export const factsOf = (row: RenderRow): ReviewFacts => ({
  kind: row.item.kind,
  createdAt: row.item.createdAt,
  contributorCount: row.item.contributorCount,
  origin: originOf(row.item),
  search: row.item.search,
});

/** What the sort reads: an unstacked row sorts as its stack did. */
export const sortFactsOf = (row: RenderRow): ReviewFacts =>
  factsOf(row.sortAs ?? row);

export interface ScopeNames {
  spaces: Map<string, string>;
}

// Collapse recommendations that fanned out from one learning (same `sourceId`,
// same staged chunk) into a single row. Drafts and recommendations with a null
// `sourceId` stand alone. Recommendation rows get their scope label resolved to
// real space names, because the row's own payload lacks them.
export function groupRows(
  items: InboxItem[],
  scopeNames: ScopeNames,
): RenderRow[] {
  const groups = new Map<string, RecInboxItem[]>();
  const rows: RenderRow[] = [];

  for (const item of items) {
    if (item.source === "recommendation" && item.recommendation.sourceId) {
      const key = item.recommendation.sourceId;
      const existing = groups.get(key);
      if (existing) existing.push(item);
      else groups.set(key, [item]);
      continue;
    }
    if (item.source === "recommendation") {
      rows.push({
        item: {
          ...item,
          scopeLabel: recScopeLabelNamed(item.recommendation, scopeNames),
        },
        recIds: [item.recommendation.id],
        groupCount: 1,
      });
      continue;
    }
    rows.push({ item, recIds: [], groupCount: 1 });
  }

  for (const group of groups.values()) {
    const rep = [...group].sort(byCreatedDesc)[0];
    if (group.length === 1) {
      rows.push({
        item: {
          ...rep,
          scopeLabel: recScopeLabelNamed(rep.recommendation, scopeNames),
        },
        recIds: [rep.recommendation.id],
        groupCount: 1,
      });
    } else {
      rows.push({
        item: { ...rep, scopeLabel: groupScopeLabel(group, scopeNames) },
        recIds: group.map((g) => g.recommendation.id),
        groupCount: group.length,
      });
    }
  }

  return rows.sort((a, b) => byCreatedDesc(a.item, b.item));
}

/**
 * Folds look-alike suggestions into one row, after the fan-out above
 * (`_review/stack-look-alikes.ts` has the rule). The row draws the newest
 * person and its `recIds` carry every person, so Approve all writes them as one
 * batch with the undo window.
 *
 * Only suggestions stack: a draft has no id that path can write, and a conflict
 * is never a row here (`ConflictInboxRows`).
 *
 * `unstacked` holds row keys, not stack keys. A stack is keyed by its oldest
 * row, so approving that one first would re-key the rest and fold them back.
 */
export function stackRows(
  rows: RenderRow[],
  unstacked: ReadonlySet<string>,
): RenderRow[] {
  const clusters = stackLookAlikes(rows, (row) =>
    row.item.source === "recommendation"
      ? suggestionLookAlike(row.item.recommendation)
      : null,
  );
  const out: RenderRow[] = [];
  for (const stacked of clusters) {
    // `rows` is newest first (`groupRows`), and a cluster keeps that order.
    const newest = stacked[0];
    if (stacked.length === 1) {
      out.push(newest);
      continue;
    }
    if (stacked.some((entry) => unstacked.has(entry.item.key))) {
      out.push(...stacked.map((entry) => ({ ...entry, sortAs: newest })));
      continue;
    }
    out.push({
      item: {
        ...newest.item,
        key: `stack:${stacked[stacked.length - 1].item.key}`,
        scopeLabel: stackScopeLabel(stacked),
        // Every person's words, so a search for one only an older person
        // says still finds the stack it is folded into.
        search: stacked.map((entry) => entry.item.search).join(" "),
      },
      recIds: stacked.flatMap((entry) => entry.recIds),
      groupCount: stacked.length,
      stacked,
    });
  }
  return out;
}

// A stack's Space column: its one Space, or "Platform +1" when its rows
// land in several, the way a fan-out says it.
function stackScopeLabel(stacked: RenderRow[]): string | null {
  const labels = [
    ...new Set(
      stacked
        .map((entry) => entry.item.scopeLabel)
        .filter((label): label is string => !!label),
    ),
  ];
  if (labels.length <= 1) return labels[0] ?? null;
  return `${labels[0]} +${labels.length - 1}`;
}

// Whether a keystroke belongs to whatever the user is typing into rather than
// to the queue. `isContentEditable` covers the rich-text surfaces; the three
// tag names cover the rest, including the inline editor's textarea.
export function isTypingTarget(target: EventTarget | null): boolean {
  const node = target as HTMLElement | null;
  if (!node || typeof node.tagName !== "string") return false;
  return (
    node.isContentEditable ||
    node.tagName === "INPUT" ||
    node.tagName === "TEXTAREA" ||
    node.tagName === "SELECT"
  );
}

function byCreatedDesc(
  a: { createdAt: string },
  b: { createdAt: string },
): number {
  return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
}

export interface SelectionPartition {
  readonly targets: InboxBatchTargets;
}

/** A batch inside its undo window: written when the timer fires, not before. */
export interface DeferredBatch {
  readonly verb: "approve" | "dismiss";
  readonly input: InboxBatchInput;
  /** Rows hidden while the window is open. */
  readonly keys: string[];
  /** What was ticked before the gesture, restored by Undo. */
  readonly selectionBefore: string[];
  readonly toastId: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * What a batch may write: every selected row, with no family exempt.
 *
 * A connector-sourced row is approved like any other. The collapsed row prints
 * its resolved scope in the meta line and its `Space` menu retargets it before
 * the write, so clicking Approve on a row showing its Space confirms that Space.
 * If an unscoped row ever needs a gate, gate it on the scope, not on the channel.
 */
export function partitionSelection(
  rows: RenderRow[],
  verb: "approve" | "dismiss",
  // Rows the reviewer retargeted with the row's `Space ▾`. Only an approve
  // carries scope; a dismiss discards the row, so an override is irrelevant to
  // it and the row takes the ordinary id-only route.
  overrides: ReadonlyMap<string, ScopeOverride> = new Map(),
  // Held how-to edits, rows from their own read. Their `Space` pick rides on
  // the approve, as a proposal's does.
  howTos: readonly HeldHowToEdit[] = [],
): SelectionPartition {
  const recommendationIds: string[] = [];
  const conventionIds: string[] = [];
  const memoryIds: string[] = [];
  const scoped: ScopedTarget[] = [];
  const howToRevisions: HowToRevisionTarget[] = howTos.map((edit) => {
    const spaceId =
      verb === "approve"
        ? heldHowToMoveTo(edit, overrides.get(heldHowToKey(edit)))
        : undefined;
    return {
      howToId: edit.howToId,
      version: edit.version,
      ...(spaceId ? { spaceId } : {}),
    };
  });

  for (const row of rows) {
    const item = row.item;
    const override = verb === "approve" ? overrides.get(item.key) : undefined;

    if (item.source === "recommendation") {
      if (override) {
        for (const id of row.recIds) {
          scoped.push({ family: "recommendation", id, ...override });
        }
        continue;
      }
      recommendationIds.push(...row.recIds);
      continue;
    }

    if (item.source === "draft-convention") {
      if (override)
        scoped.push({
          family: "convention",
          id: item.convention.id,
          ...override,
        });
      else conventionIds.push(item.convention.id);
      continue;
    }
    if (override)
      scoped.push({ family: "memory", id: item.memory.id, ...override });
    else memoryIds.push(item.memory.id);
  }

  return {
    targets: {
      recommendationIds,
      conventionIds,
      memoryIds,
      scoped,
      howToRevisions,
    },
  };
}

function recScopeLabelNamed(
  rec: Recommendation,
  scopeNames: ScopeNames,
): string | null {
  const level =
    rec.scopeLevel ??
    rec.fact?.scopeLevel ??
    rec.corrections?.[0]?.scopeLevel ??
    null;
  if (!level) return null;
  const spaceName = rec.spaceId ? scopeNames.spaces.get(rec.spaceId) : null;
  return spaceCell(level as ContextScopeLevel, spaceName);
}

/**
 * A row's Space column: the Space's name, or "Workspace". Not
 * `context-format`'s `scopeLabel`, which writes "Space: Platform" for a line
 * of prose; in a column under a "Space" head the prefix says it twice.
 */
function spaceCell(
  level: ContextScopeLevel,
  spaceName: string | null | undefined,
): string {
  if (level === "WORKSPACE") return "Workspace";
  return spaceName ?? "Space";
}

// "Platform +4": one claim fanned out to five Spaces, in the Space column.
function groupScopeLabel(
  group: RecInboxItem[],
  scopeNames: ScopeNames,
): string {
  const names = group
    .map((g) =>
      g.recommendation.spaceId
        ? scopeNames.spaces.get(g.recommendation.spaceId)
        : null,
    )
    .filter((name): name is string => !!name);
  const first = names[0] ?? "Space";
  return `${first} +${group.length - 1}`;
}

export function normalizeRec(rec: Recommendation): InboxItem {
  const isRule =
    rec.type === "CONVENTION" ||
    rec.type === "PATTERN" ||
    rec.type === "GOTCHA";
  const kind: InboxItem["kind"] = isRule ? "RULE" : "MEMORY";

  const headline =
    rec.type === "FACT" ? (rec.fact?.name ?? rec.body) : rec.body;
  const subtitle = rec.type === "FACT" ? (rec.fact?.description ?? null) : null;

  return {
    key: `rec:${rec.id}`,
    kind,
    headline,
    subtitle,
    provenance: provenanceForRec(rec),
    from: fromForRec(rec),
    // 0 (UNMEASURED, as drafts are) on a rules import: its "1 dev" is the
    // person who ran `harbor init`, and a file is not a dev.
    contributorCount: rec.importedFrom ? 0 : rec.uniqueUserCount,
    scopeLabel: scopeLabelForRec(rec),
    createdAt: rec.createdAt,
    expiresOn: rec.expiresAt ? rec.expiresAt.slice(0, 10) : null,
    writtenOn: writtenOnForRec(rec),
    // The row's own text, whichever shape it arrived in: a rule keeps it on
    // `body`, a memory recommendation on its attached entity.
    search: buildSearchText([
      rec.body,
      rec.fact?.name,
      rec.fact?.description,
      rec.fact?.content,
    ]),
    source: "recommendation",
    recommendation: rec,
  };
}

export function normalizeDraftConv(c: Convention): InboxItem {
  return {
    key: `draft-conv:${c.id}`,
    kind: "RULE",
    // Provenance (the verbatim span the rule was read out of) is the open row's
    // `<SourceQuote />`, with its link to the document, so the subtitle stays
    // empty to avoid printing the same quote twice.
    subtitle: null,
    headline: c.body,
    provenance: c.knowledgeSource
      ? `extracted from ${c.knowledgeSource.name}`
      : `drafted by ${displayName(c.createdBy)}`,
    from: c.knowledgeSource
      ? { label: c.knowledgeSource.name, icon: FileText }
      : { label: displayName(c.createdBy), icon: null },
    // 0 = UNMEASURED: `uniqueUserCount` is a Recommendation column and drafts
    // have no equivalent. `review-filters.ts` sinks them under the contributors
    // sort rather than tying them at the bottom of a real scale.
    contributorCount: 0,
    scopeLabel: spaceCell(c.scopeLevel, c.space?.name),
    createdAt: c.createdAt,
    expiresOn: c.expiresAt ? c.expiresAt.slice(0, 10) : null,
    search: buildSearchText([c.body, c.context]),
    source: "draft-convention",
    convention: c,
  };
}

export function normalizeDraftMemory(m: Fact): InboxItem {
  return {
    key: `draft-mem:${m.id}`,
    kind: "MEMORY",
    headline: m.name,
    subtitle: m.description || null,
    provenance: `drafted by ${displayName(m.createdBy)}`,
    from: { label: displayName(m.createdBy), icon: null },
    contributorCount: 0,
    scopeLabel: spaceCell(m.scopeLevel, m.space?.name),
    createdAt: m.createdAt,
    search: buildSearchText([m.name, m.description, m.content]),
    source: "draft-memory",
    memory: m,
  };
}

/**
 * The source day of a connector row, or null when it is the day the row
 * was read (nothing to add) or the pipeline recorded none (older rows carry
 * only the read time).
 */
function writtenOnForRec(rec: Recommendation): string | null {
  const written = rec.provenance?.validAt?.slice(0, 10);
  if (!written) return null;
  return written === rec.createdAt.slice(0, 10) ? null : written;
}

function provenanceForRec(rec: Recommendation): string {
  const corrections = rec.corrections ?? [];
  if (corrections.length > 0) {
    const flavor =
      rec.type === "PATTERN"
        ? "a pattern"
        : rec.type === "GOTCHA"
          ? "a gotcha"
          : "a correction";
    return `captured from ${flavor}`;
  }
  const connectorMeta = connectorSourceMeta(rec);
  if (connectorMeta) {
    // Name the person when the pipeline recorded one. "captured from GitHub"
    // says where a rule came from and nothing about whose judgement it is.
    // `writingAuthor` makes a row with no recorded author say nothing rather than
    // name the approver, and `atomAuthor` gets no `createdBy` for the same reason.
    const wrote = writingAuthor(atomAuthor(null, rec.authorIdentity));
    // a row from a coding agent's PR says so, and a
    // reviewer's correction of the agent says it was a review. The PR link is
    // the row's source link already.
    const fromAgentPr = agentPrOrigin(
      rec.provenance?.agentPr,
      wrote ? displayName(wrote) : null,
    );
    if (fromAgentPr) return fromAgentPr;
    return wrote
      ? `by ${displayName(wrote)} on ${connectorMeta.label}`
      : `captured from ${connectorMeta.label}`;
  }
  // `harbor init`'s rules import. A repo file wrote it and the person who
  // ran `init` only carried it in, so "submitted by <them>" credited a person
  // with a CLAUDE.md. The file leads and the person is named as the importer.
  // The repo too: one Space holds several repos, and each has its own
  // `AGENTS.md`.
  if (rec.importedFrom) {
    const importer = rec.originator
      ? displayName(rec.originator)
      : rec.capturedBy;
    const repo = repoLabel(rec.originRepoUrl);
    const file = repo ? `${rec.importedFrom} in ${repo}` : rec.importedFrom;
    return importer ? `from ${file} · imported by ${importer}` : `from ${file}`;
  }
  // A rule the person stated to their agent, carried with their own words
  // They said it; the agent only wrote it
  // down, so "submitted" would undersell whose rule it is.
  if (rec.evidence?.statedBy && rec.originator) {
    return `said by ${displayName(rec.originator)}`;
  }
  // Name the human who submitted the learning (agent capture through the CLI).
  // `originator` is the resolved User (hydrated for every row), so prefer it over
  // the `capturedBy` source tag - the tag is the fallback for a cross-env token
  // whose recorder has no local User row.
  if (rec.originator) return `submitted by ${displayName(rec.originator)}`;
  if (rec.capturedBy) return `submitted by ${rec.capturedBy}`;
  if (rec.sourceType === "PR_REVIEW") return "captured from a PR review";
  if (rec.sourceType === "TASK") return "captured from a task";
  if (rec.sourceType === "CHAT") return "captured from chat";
  return "auto-captured";
}

/**
 * The From column: `provenanceForRec`'s sentence cut down to its subject.
 *
 * Same order of precedence, so the cell and the sentence it abbreviates
 * never disagree: a connector row names its author when the pipeline recorded
 * one (with the connector's logo either way), a rules import names its file,
 * and only then the person who submitted it.
 */
function fromForRec(rec: Recommendation): RowFrom {
  const connectorMeta = connectorSourceMeta(rec);
  if (connectorMeta) {
    const wrote = writingAuthor(atomAuthor(null, rec.authorIdentity));
    return {
      label: wrote ? displayName(wrote) : connectorMeta.label,
      icon: connectorMeta.icon,
    };
  }
  if (rec.importedFrom) {
    return { label: rulesFileLabel(rec.importedFrom), icon: FileText };
  }
  if (rec.originator) return { label: displayName(rec.originator), icon: null };
  if (rec.capturedBy) return { label: rec.capturedBy, icon: null };
  if ((rec.corrections ?? []).length > 0) {
    return { label: "Correction", icon: null };
  }
  if (rec.sourceType === "PR_REVIEW") return { label: "PR review", icon: null };
  if (rec.sourceType === "TASK") return { label: "Task", icon: null };
  if (rec.sourceType === "CHAT") return { label: "Chat", icon: null };
  return { label: "Auto-captured", icon: null };
}

function scopeLabelForRec(rec: Recommendation): string | null {
  const level =
    rec.scopeLevel ??
    rec.fact?.scopeLevel ??
    rec.corrections?.[0]?.scopeLevel ??
    null;
  if (!level) return null;
  return spaceCell(level as ContextScopeLevel, null);
}

/**
 * `email` is nullable because an author is not always an account here:
 * an external identity has a handle and no
 * address. Unchanged for everyone who does have one.
 */
export function displayName(user: {
  name: string | null;
  email: string | null;
}): string {
  if (user.name && user.name.trim()) return user.name;
  return user.email ? (user.email.split("@")[0] ?? user.email) : "Unknown";
}
