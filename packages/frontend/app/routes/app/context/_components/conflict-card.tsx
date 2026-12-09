import { useMemo, useRef, useState } from "react";

import { formatDistanceToNow } from "date-fns";
import {
  ArrowRight,
  ExternalLink,
  Loader2,
  Scale,
  Sparkles,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  useDraftConflictMerge,
  useResolveConflict,
  useRoutedConflicts,
  type ConflictDecider,
  type ConflictLabel,
  type ConflictResolveAction,
  type MergeDraft,
  type RoutedConflict,
  type RuleVoice,
} from "@/lib/api/conflicts";
import type { ConventionSource } from "@/lib/api/conventions";
import { LEARNING_BODY_MAX_LENGTH } from "@/lib/constants";
import type { WorkspaceMember } from "@/lib/types/interfaces";
import { cn } from "@/lib/utils";
import { displayName } from "@/lib/utils/display-name";
import { safeHttpUrl } from "@/lib/utils/safe-http-url";
import { useWorkspaceStore } from "@/stores/workspaces";

import { AutoGrowTextarea } from "./auto-grow-textarea";
import { CATEGORY_LABEL, scopeLabel } from "./context-format";
import {
  REVIEW_CELL,
  REVIEW_ROW_GRID,
  REVIEW_ROW_PADDING,
  REVIEW_WIDE_CELL,
} from "../_review/review-columns";
import {
  buildSearchText,
  conflictMatchesReview,
  type ReviewFilterState,
} from "../_review/review-filters";
import { compactAge } from "../_review/row-meta";

// The owner conflict-resolution card: a routed contradiction the deterministic ladder
// couldn't auto-resolve, with both live rules, the ladder's basis, projected
// impact, and the three owner actions. Rendered as a distinct "Needs your
// decision" tier above the normal suggestion inbox.

type PeopleById = Map<string, WorkspaceMember>;
interface ScopeNames {
  spaces: Map<string, string>;
}

/** Fallback attribution when the incumbent has no resolvable owner. */
function sourceLabel(source: ConventionSource): string {
  switch (source) {
    case "MANUAL":
      return "added manually";
    case "CORRECTION":
      return "from a correction";
    case "IMPORTED":
      return "imported";
    case "EXTRACTED":
      return "auto-captured";
    default:
      return "added";
  }
}

/**
 * The ladder's basis, in plain words - the load-bearing anti-rubber-stamp aid.
 * Never fabricates a reason: an owner-locked (CERTIFIED) or unknown rung returns a
 * neutral prompt so the owner isn't nudged toward an unjustified action.
 */
function whyResolution(
  decidedBy: ConflictDecider | null,
  verdict: string | null,
): string | null {
  if (decidedBy === "LADDER_CERTIFIED")
    return "the current rule is protected, so this needs your confirmation";
  if (!verdict) return null;
  const side =
    verdict === "CHALLENGER_WINS" ? "the new rule" : "the current rule";
  switch (decidedBy) {
    case "LADDER_AUTHORITY":
      return `${side} has more authority, such as a merged PR`;
    case "LADDER_RECENCY":
      return `${side} is newer`;
    case "LADDER_CONFIDENCE":
      return `${side} has higher confidence`;
    case "LADDER_CORROBORATION":
      return `${side} is backed by more evidence`;
    default:
      return null;
  }
}

/** Challenger provenance → label (+ optional guarded permalink). */
function challengerAttribution(challenger: RoutedConflict["challenger"]): {
  label: string;
  href: string | null;
} {
  const prov =
    challenger.provenance && typeof challenger.provenance === "object"
      ? (challenger.provenance as Record<string, unknown>)
      : null;
  const href = prov
    ? safeHttpUrl(
        [prov.url, prov.sourceUrl, prov.prUrl, prov.permalink].find(
          (v): v is string => typeof v === "string",
        ) ?? null,
      )
    : null;
  const prNum =
    prov && typeof prov.prNumber === "number"
      ? prov.prNumber
      : prov && typeof prov.pr === "number"
        ? prov.pr
        : null;
  // A LANDED challenger is a rule that was already approved and is being
  // served. Its capture channel is not on this read, and "new capture" would be
  // the wrong sentence anyway: the point of the card is that this one is live.
  if (challenger.kind === "LANDED") {
    return { label: "an approved rule, live now", href };
  }
  if (prNum) return { label: `from PR #${prNum}`, href };
  switch (challenger.sourceType) {
    case "PR_REVIEW":
      return { label: "from a PR review", href };
    case "CHAT":
      return { label: "from chat", href: null };
    case "TASK":
      return { label: "from a task", href: null };
    case "SLACK":
      return { label: "from Slack", href };
    case "EMAIL":
      return { label: "from email", href: null };
    case "CALENDAR":
      return { label: "from a meeting", href: null };
    case "TRANSCRIPT":
      return { label: "from a transcript", href: null };
    case "MANUAL":
      return { label: "added manually", href: null };
    default:
      return { label: "new capture", href };
  }
}

/** "said by Maya" for a side a person stated in their own words, else null. */
function saidBy(side: RuleVoice): string | null {
  if (!side.statedBy || !side.author) return null;
  return `said by ${displayName(side.author)}`;
}

function ago(iso: string): string {
  return formatDistanceToNow(new Date(iso), { addSuffix: true });
}

interface ConflictCardProps {
  conflict: RoutedConflict;
  personById: PeopleById;
  scopeNames: ScopeNames;
  resolving: boolean;
  onResolve: (action: ConflictResolveAction, mergedBody?: string) => void;
  /**
   * Ask the server to draft the rule that would replace both. Injected like
   * `onResolve` - the card stays props-driven, so every one of its states is
   * reachable in a test without a query client or a network.
   */
  onDraftMerge: () => Promise<MergeDraft>;
}

/**
 * The client's own stitch, for when the draft REQUEST fails outright (network,
 * 500) rather than the model failing behind it - the server's fallback never
 * arrives in that case, and the merge box still has to open with both rules in
 * it. Same order the card shows them: current rule first.
 */
function stitchBodies(incumbentBody: string, challengerBody: string): string {
  return `${incumbentBody.trim()}\n\n${challengerBody.trim()}`;
}

/**
 * How much of a rule body the expanded card shows before clamping: three
 * lines, applied as the literal `line-clamp-3` below. The decision needs each
 * rule's first sentences; the rest is one click away. Below this length a body
 * already fits, so the toggle would be noise.
 */
const EXPANDABLE_CHARS = 200;

/** The card's heading. "May" on the two held-neighbour labels because the
 *  label is a hint, not a verdict. */
const HEADING: Record<ConflictLabel, string> = {
  CONTRADICTS: "Conflicting rules",
  DUPLICATE: "May repeat a live rule",
  REFINES: "May narrow a live rule",
};

function RuleRow({
  tag,
  tagTone,
  body,
  quote,
  meta,
  metaHref,
  expanded,
}: {
  tag: string;
  tagTone: "current" | "new";
  body: string;
  /** The person's own words, when they stated this rule to their agent. */
  quote?: string | null;
  meta: string;
  metaHref?: string | null;
  expanded: boolean;
}) {
  return (
    <div className="flex gap-3">
      <span
        className={cn(
          "mt-0.5 inline-flex h-5 shrink-0 items-center rounded px-1.5 text-xs font-medium",
          tagTone === "current"
            ? "bg-accent text-text-secondary"
            : "bg-status-warning/10 text-status-warning",
        )}
      >
        {tag}
      </span>
      <div className="min-w-0 flex-1">
        <p
          className={cn(
            "whitespace-pre-wrap text-sm text-text-primary",
            // Literal, never `line-clamp-${n}`: Tailwind's JIT scans source
            // TEXT, so an interpolated class name is emitted by nothing and the
            // clamp silently does not exist.
            !expanded && "line-clamp-3",
          )}
          data-expanded={expanded}
        >
          {body}
        </p>
        {quote && (
          <p className="mt-1 whitespace-pre-wrap text-xs italic text-text-secondary">
            &ldquo;{quote}&rdquo;
          </p>
        )}
        <p className="mt-0.5 text-xs text-text-tertiary">
          {metaHref ? (
            <a
              href={metaHref}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 hover:text-text-secondary hover:underline"
            >
              {meta}
              <ExternalLink className="size-3" />
            </a>
          ) : (
            meta
          )}
        </p>
      </div>
    </div>
  );
}

/**
 * The anti-rubber-stamp aid, in one clause of the incumbent's meta line.
 *
 *  - measured, served: the number and its denominator, never a bare count,
 *    since "12" means little without the number of sessions run.
 *  - measured, zero: said out loud. This rule is live and reached nobody in
 *    the window.
 *  - unmeasured: also said out loud, because silence reads as "unused".
 */
function footprintLabel(
  reporting: RoutedConflict["reportingSessions"],
): string {
  if (!reporting) return "usage not measured yet";
  const { served, total } = reporting;
  return `served in ${served} of ${total} reporting session${
    total === 1 ? "" : "s"
  }`;
}

export function ConflictCard({
  conflict,
  personById,
  scopeNames,
  resolving,
  onResolve,
  onDraftMerge,
}: ConflictCardProps) {
  const { incumbent, challenger } = conflict;
  const verdict = conflict.substantiveVerdict;

  const spaceName = conflict.spaceId
    ? scopeNames.spaces.get(conflict.spaceId)
    : null;
  const ownerName = incumbent.ownerId
    ? personById.get(incumbent.ownerId)?.user.name
    : null;
  // a rule a person stated to their agent
  // names them and carries their words, so a change of mind reads as two
  // people's sentences rather than two anonymous rules.
  const incumbentSaid = saidBy(incumbent);
  const incumbentMeta = [
    incumbentSaid ??
      (ownerName ? `added by ${ownerName}` : sourceLabel(incumbent.source)),
    ago(incumbent.createdAt),
    footprintLabel(conflict.reportingSessions),
  ]
    .filter(Boolean)
    .join(" · ");

  const attribution = challengerAttribution(challenger);
  const challengerMeta = [
    saidBy(challenger) ?? attribution.label,
    ago(challenger.createdAt),
  ]
    .filter(Boolean)
    .join(" · ");

  const [expanded, setExpanded] = useState(false);
  // The merge editor. `null` = closed; a string = open, holding what will be
  // sent. It starts as the draft and is the owner's to rewrite entirely.
  const [mergeBody, setMergeBody] = useState<string | null>(null);
  const [mergeIsStitch, setMergeIsStitch] = useState(false);
  const [drafting, setDrafting] = useState(false);
  // Which draft request the editor is waiting on. Cancel moves it on, so a
  // draft that lands after Cancel is dropped instead of reopening the editor.
  const draftRequest = useRef(0);

  const closeMerge = (): void => {
    draftRequest.current += 1;
    setDrafting(false);
    setMergeBody(null);
  };

  const openMerge = async (): Promise<void> => {
    // Open the box first, empty and busy, rather than after the draft lands: a
    // button that does nothing visible for two seconds reads as broken, and the
    // owner can go on reading both rules while the model writes.
    setMergeBody("");
    setMergeIsStitch(false);
    setDrafting(true);
    const request = ++draftRequest.current;
    try {
      const drafted = await onDraftMerge();
      if (request !== draftRequest.current) return;
      setMergeBody(drafted.body);
      setMergeIsStitch(drafted.fallback);
    } catch {
      if (request !== draftRequest.current) return;
      // The REQUEST failed (network, 500), so the server's own stitch never
      // arrived - stitch here instead. The box always opens with both rules in
      // it, because the owner could always have written this merge unaided.
      setMergeBody(stitchBodies(incumbent.body, challenger.body));
      setMergeIsStitch(true);
    } finally {
      if (request === draftRequest.current) setDrafting(false);
    }
  };

  const mergeTooLong = (mergeBody?.length ?? 0) > LEARNING_BODY_MAX_LENGTH;
  const canSubmitMerge =
    !!mergeBody && mergeBody.trim().length > 0 && !mergeTooLong && !resolving;

  const canExpand =
    incumbent.body.length > EXPANDABLE_CHARS ||
    challenger.body.length > EXPANDABLE_CHARS;

  // A capture held beside a SIMILAR live rule, not an opposed one. The
  // label is a hint (hand-read at about 4 right in 8), so the card names the
  // relationship loosely, suggests no winner, and drops the ladder's "why":
  // that prose explains who wins a contradiction, and nobody is opposed here.
  const isNeighbour = conflict.label !== "CONTRADICTS";
  const why = isNeighbour ? null : whyResolution(conflict.decidedBy, verdict);
  // An owner-locked (CERTIFIED) incumbent still carries a merits `substantiveVerdict`
  // (often CHALLENGER_WINS), but the ladder deliberately routed it for CONFIRMATION
  // rather than suggesting a supersede. Suppress the primary-action nudge on that rung
  // so it matches the neutral `whyResolution` prose - highlighting "Keep B" on a
  // protected rule is the exact rubber-stamp pull the design guards against.
  const suggested: ConflictResolveAction | null =
    isNeighbour || conflict.decidedBy === "LADDER_CERTIFIED"
      ? null
      : verdict === "CHALLENGER_WINS"
        ? "KEEP_CHALLENGER"
        : verdict === "INCUMBENT_WINS"
          ? "KEEP_INCUMBENT"
          : null;

  return (
    <div className="rounded-lg border border-border bg-card p-4">
      <div className="mb-3 flex items-center gap-2 text-xs text-text-tertiary">
        <Scale className="size-3 text-sun" />
        <span className="font-medium text-text-secondary">
          {HEADING[conflict.label]} · needs your call
        </span>
        <span>·</span>
        <span>{CATEGORY_LABEL[incumbent.category] ?? "General"}</span>
        <span>·</span>
        <span>{scopeLabel(conflict.scopeLevel, spaceName)}</span>
      </div>
      <div className="space-y-3">
        <RuleRow
          tag="A · current"
          tagTone="current"
          body={incumbent.body}
          quote={incumbent.statedBy}
          meta={incumbentMeta}
          expanded={expanded}
        />
        <RuleRow
          // "New" is a lie for a supersession pair: B is not waiting at
          // the door, it is already being injected beside A. The tag is what
          // tells the reader that keeping A is not a no-op.
          tag={challenger.kind === "LANDED" ? "B · also live" : "B · new"}
          tagTone="new"
          body={challenger.body}
          quote={challenger.statedBy}
          meta={challengerMeta}
          metaHref={attribution.href}
          expanded={expanded}
        />
      </div>
      {/* One toggle for the pair, not one per rule: the decision is a
          comparison, and two independently-expanded halves is the shape that
          makes a reader scroll between them to compare. */}
      {canExpand && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-2 text-xs text-text-tertiary hover:text-text-secondary hover:underline"
        >
          {expanded ? "Show less" : "Show both rules in full"}
        </button>
      )}

      {why && (
        <p className="mt-3 text-xs text-text-secondary">
          <span className="text-text-tertiary">Why: </span>
          {why}
        </p>
      )}

      {mergeBody === null ? (
        <div className="mt-4 flex flex-wrap gap-2">
          {/* The ladder's pick is the card's one primary; with no pick,
                the four are equal choices and all secondary. */}
          <Button
            size="sm"
            variant={suggested === "KEEP_CHALLENGER" ? "default" : "secondary"}
            data-suggested={suggested === "KEEP_CHALLENGER"}
            disabled={resolving}
            onClick={() => onResolve("KEEP_CHALLENGER")}
          >
            {/* "Archive" is the word the rest of the app uses for taking a
                  rule out of use. */}
            Keep B <ArrowRight className="size-3" /> archive A
          </Button>
          <Button
            size="sm"
            variant={suggested === "KEEP_INCUMBENT" ? "default" : "secondary"}
            data-suggested={suggested === "KEEP_INCUMBENT"}
            disabled={resolving}
            onClick={() => onResolve("KEEP_INCUMBENT")}
          >
            {/* For a landed pair this arm archives B, so the button has
                  to say so. On the proposal path it only dismisses a suggestion. */}
            {challenger.kind === "LANDED" ? (
              <>
                Keep A <ArrowRight className="size-3" /> archive B
              </>
            ) : (
              "Keep A"
            )}
          </Button>
          {/* The arm that is not a choice between them. Not styled as the
                suggestion even when the ladder is undecided: the merge is the
                most expensive act on this card (it retires two live rules and
                mints a third) and must be chosen deliberately. */}
          <Button
            size="sm"
            variant="secondary"
            disabled={resolving}
            onClick={openMerge}
          >
            Merge into one rule
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={resolving}
            onClick={() => onResolve("KEEP_BOTH")}
          >
            {isNeighbour ? "Keep both" : <>These don&apos;t conflict</>}
          </Button>
        </div>
      ) : (
        /* The merge editor REPLACES the action row rather than sitting under
             it: a card offering "keep A" beside a half-written merge is a card
             asking two questions at once. */
        <div className="mt-4">
          <div className="mb-1.5 flex items-center gap-1.5 text-xs text-text-tertiary">
            {drafting ? (
              <>
                <Loader2 className="size-3 animate-spin" />
                <span>Drafting a rule that replaces both…</span>
              </>
            ) : mergeIsStitch ? (
              <span>
                Couldn&apos;t draft one. Both rules are below; merge them
                yourself.
              </span>
            ) : (
              <>
                <Sparkles className="size-3" />
                <span>
                  Drafted from both rules. Read it before you replace them.
                </span>
              </>
            )}
          </div>
          <AutoGrowTextarea
            value={mergeBody}
            onValueChange={setMergeBody}
            disabled={drafting}
            aria-label="The merged rule"
            placeholder={drafting ? "" : "The rule that replaces both"}
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="default"
              disabled={!canSubmitMerge || drafting}
              onClick={() => onResolve("MERGE", mergeBody.trim())}
            >
              Replace both with this
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={resolving}
              onClick={closeMerge}
            >
              Cancel
            </Button>
            {/* Says what the confirm does, and it is not the same sentence on
                  both shapes: a landed pair loses two live rules, a proposal
                  loses one and consumes the capture. */}
            <span className="text-xs text-text-tertiary">
              {mergeTooLong
                ? `${mergeBody.length.toLocaleString()} / ${LEARNING_BODY_MAX_LENGTH.toLocaleString()} characters. Trim it to save.`
                : challenger.kind === "LANDED"
                  ? "Archives both rules and sends this one to your agents"
                  : "Archives the current rule and approves this in place of the new one"}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * How many conflicts the queue is carrying.
 *
 * The page needs this and not just the rows: a workspace with **zero
 * proposals and two conflicts** would otherwise render "nothing to review" over
 * a list that was never mounted - the rows live inside the queue now, so the
 * queue's own empty test has to know about them. Shares the React Query cache
 * entry with {@link ConflictInboxRows}, so it costs no second fetch.
 */
export function useRoutedConflictCount(filter?: ConflictFilter): number {
  return useShownConflicts(filter).length;
}

/** The queue's narrowing, as it applies to a conflict row. */
export type ConflictFilter = Pick<
  ReviewFilterState,
  "query" | "kind" | "source"
>;

/** What a search over the queue reads on a conflict: both rules' text. */
function conflictSearchText(conflict: RoutedConflict): string {
  return buildSearchText([conflict.incumbent.body, conflict.challenger.body]);
}

/**
 * The routed conflicts the queue shows under `filter`, or all of them without
 * one. One derivation for the rows and for the count, so the page's empty
 * state can never disagree with the list.
 */
function useShownConflicts(filter?: ConflictFilter): RoutedConflict[] {
  const { data } = useRoutedConflicts();
  // The filter's three strings, not its object: the page builds a new one
  // every render.
  const query = filter?.query;
  const kind = filter?.kind;
  const source = filter?.source;
  return useMemo(() => {
    const all = data ?? [];
    if (query === undefined || kind === undefined || source === undefined) {
      return all;
    }
    return all.filter((conflict) =>
      conflictMatchesReview(conflictSearchText(conflict), {
        query,
        kind,
        source,
      }),
    );
  }, [data, query, kind, source]);
}

/** The first sentence of a rule, for the collapsed row. */
function firstSentence(body: string, max = 110): string {
  const trimmed = body.trim().replace(/\s+/g, " ");
  const stop = trimmed.search(/[.!?](\s|$)/);
  const candidate =
    stop > 0 && stop < max ? trimmed.slice(0, stop + 1) : trimmed.slice(0, max);
  return candidate.length < trimmed.length
    ? `${candidate.trimEnd()}…`
    : candidate;
}

/**
 * One conflict, as a row of the review queue. The pair expands to the full
 * text of both rules, because nobody should supersede a rule from a summary.
 */
function ConflictInboxRow(props: ConflictCardProps & { conflictId: string }) {
  const [open, setOpen] = useState(false);
  const { conflict } = props;
  const challenger = conflict.challenger;

  const space =
    conflict.scopeLevel === "WORKSPACE"
      ? "Workspace"
      : ((conflict.spaceId
          ? props.scopeNames.spaces.get(conflict.spaceId)
          : null) ?? "Space");
  const author = challenger.author ? displayName(challenger.author) : null;

  return (
    // One line in the queue's columns, in Ember rather than an amber wash: a
    // conflict is waiting for you, which is one of Ember's jobs, so the row is
    // as quiet as its neighbours and its Kind badge carries the mark. Both
    // rules are still one click away in full.
    <li className="hover:bg-neutral-100">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={cn(REVIEW_ROW_GRID, REVIEW_ROW_PADDING, "w-full text-left")}
      >
        {/* Not selectable (a conflict is resolved in its card, never in a
            batch), but the gutter is kept so the claim starts on the column. */}
        <span className={REVIEW_CELL} />
        <span className={cn(REVIEW_CELL, "gap-1.5 text-sm leading-5")}>
          <span className="shrink-0 text-text-primary">
            {HEADING[conflict.label]}
          </span>
          {/* The new side, since it is what is asking to come in. The live
              rule it collides with is the first thing the open card shows. */}
          <span className="truncate text-text-secondary">
            {firstSentence(challenger.body)}
          </span>
        </span>
        <span className={cn(REVIEW_CELL, REVIEW_WIDE_CELL)}>
          {/* Sand, semibold, with an edge, so the one row that needs a
              decision does not wear the quietest chip in the column. Sand is
              the Hold colour, the brand's "waiting on you". */}
          <span className="inline-flex h-5 items-center gap-1 rounded-lg bg-mode-hold/[0.16] px-1.5 text-xs font-semibold text-mode-hold-foreground ring-1 ring-inset ring-mode-hold/45">
            <Scale className="size-3 shrink-0" strokeWidth={2.4} />
            Conflict
          </span>
        </span>
        <span
          className={cn(
            REVIEW_CELL,
            REVIEW_WIDE_CELL,
            "text-sm text-text-secondary",
          )}
        >
          <span className="truncate">
            {author ?? <span className="text-text-tertiary">Unknown</span>}
          </span>
        </span>
        <span
          className={cn(
            REVIEW_CELL,
            REVIEW_WIDE_CELL,
            "text-sm text-text-secondary",
          )}
        >
          <span className="truncate">{space}</span>
        </span>
        <span
          className={cn(
            REVIEW_CELL,
            REVIEW_WIDE_CELL,
            "justify-end text-sm tabular-nums text-text-tertiary",
          )}
          title={ago(conflict.detectedAt)}
        >
          {compactAge(conflict.detectedAt)}
        </span>
        <span className={REVIEW_CELL} />
      </button>
      {open && (
        <div className="border-t border-border px-1 pb-1">
          <ConflictCard {...props} />
        </div>
      )}
    </li>
  );
}

/**
 * The routed conflicts, rendered as the first rows of the review queue.
 *
 * Self-contained: fetches the routed queue and renders nothing when it is empty
 * / loading / errored - it is additive to the queue, so a failed independent
 * read must never disturb the rest of the page. Per-row `editable` is gated on
 * the conflict's OWN scope (the list is access-only; resolve needs manage rights at the scope).
 */
export function ConflictInboxRows({ filter }: { filter?: ConflictFilter }) {
  const activeWorkspace = useWorkspaceStore((s) => s.activeWorkspace);
  const conflicts = useShownConflicts(filter);
  const resolve = useResolveConflict();
  const draft = useDraftConflictMerge();

  const personById = useMemo<PeopleById>(() => {
    const map: PeopleById = new Map();
    for (const person of activeWorkspace?.people ?? [])
      map.set(person.user.id, person);
    return map;
  }, [activeWorkspace]);

  const scopeNames = useMemo<ScopeNames>(() => {
    const spaces = new Map<string, string>();
    for (const p of activeWorkspace?.spaces ?? []) spaces.set(p.id, p.name);
    return { spaces };
  }, [activeWorkspace]);

  if (conflicts.length === 0) return null;

  return (
    <>
      {conflicts.map((c) => (
        <ConflictInboxRow
          key={c.id}
          conflictId={c.id}
          conflict={c}
          personById={personById}
          scopeNames={scopeNames}
          resolving={
            resolve.isPending && resolve.variables?.conflictId === c.id
          }
          onResolve={(action, mergedBody) =>
            resolve.mutate({ conflictId: c.id, action, mergedBody })
          }
          onDraftMerge={() => draft.mutateAsync({ conflictId: c.id })}
        />
      ))}
    </>
  );
}
