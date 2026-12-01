// One row of the review inbox, and the body it expands into.
import { useEffect, useRef, useState } from "react";

import { format, formatDistanceToNow, parseISO } from "date-fns";
import { Check, Pencil, UnfoldVertical, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  isUnderMinLength,
  MinLengthHint,
} from "@/components/shared/min-length-hint";
import { ActionTooltip } from "@/components/ui/action-tooltip";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useDebounce } from "@/hooks/use-debounce";
import { type Convention } from "@/lib/api/conventions";
import {
  type ContradictionCandidate,
  useRecommendationContradictions,
  useRouteToOwner,
} from "@/lib/api/recommendations";
import { FACT_LABEL } from "@/lib/edition-copy";
import { cn } from "@/lib/utils";
import { safeHttpUrl } from "@/lib/utils/safe-http-url";

import {
  REVIEW_CELL,
  REVIEW_ROW_GRID,
  REVIEW_WIDE_CELL,
} from "./review-columns";
import {
  type InboxItem,
  type EditableValues,
  KIND_META,
  displayKindOf,
  connectorMetaOf,
  isBodyShape,
  initialEditable,
  EDITED_BODY_MIN,
  isTypingTarget,
  displayName,
  LEARNING_BODY_MAX,
} from "./review-items";
import { compactAge, leadSentence, metaLine } from "./row-meta";
import { RowScopePicker, type ScopeOverride } from "./row-scope-picker";
import { AutoGrowTextarea } from "../_components/auto-grow-textarea";
import { CaptureEvidence } from "../_components/capture-evidence";
import { ContradictionDecision } from "../_components/contradiction-decision";
import {
  ConnectorQuote,
  SourceQuote as SharedSourceQuote,
} from "../_components/source-quote";
import { KindBadge } from "../_knowledge/kind-badge";

/**
 * Where a row's text starts, measured from the `<li>`'s content box, so the
 * open panel lands in the same column as the claim above it:
 * checkbox 16 + column gap 16 = 32. Change the first column or the gap of
 * `REVIEW_ROW_GRID` and this changes with them.
 */
const ROW_TEXT_GUTTER = "pl-8";

export function InboxRow({
  item,
  groupCount,
  onUnstack,
  editable,
  selected,
  focused,
  expanded,
  scopeOverride,
  onToggleExpand,
  onFocusRow,
  onToggleSelect,
  onShiftSelect,
  onScopeChange,
  onApprove,
  onDismiss,
}: {
  item: InboxItem;
  groupCount: number;
  /**
   * Present on a look-alike stack, and only there. Splits it back into its
   * people, in place ("Review one by one").
   */
  onUnstack?: () => void;
  editable: boolean;
  selected: boolean;
  /** The keyboard cursor. One row at a time; `j`/`k` move it. */
  focused: boolean;
  expanded: boolean;
  scopeOverride?: ScopeOverride;
  onToggleExpand: () => void;
  onFocusRow: () => void;
  onToggleSelect: () => void;
  /**
   * Shift-click anywhere on the row: select it, and everything between it and
   * the anchor (see `useRangeSelect`). A plain click on this row EXPANDS it, so
   * the modifier is what separates "open this" from "tick this".
   */
  onShiftSelect: () => void;
  onScopeChange: (next: ScopeOverride) => void;
  onApprove: (edited?: EditableValues) => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation("context");
  const meta = KIND_META[displayKindOf(item)];
  const connector = connectorMetaOf(item);
  // Only a capture carries one, and only when the agent attached something -
  // so this is null on most rows and the panel below stays the height it was.
  const captureEvidence =
    item.source === "recommendation"
      ? (item.recommendation.evidence ?? null)
      : null;
  // The person whose own words the rule is, for the receipt's byline.
  const saidByUser =
    item.source === "recommendation" && item.recommendation.originator;
  const saidBy = saidByUser ? displayName(saidByUser) : null;
  // why it waits, from the list the capture paths store.
  const heldBecause =
    item.source === "recommendation"
      ? (item.recommendation.heldBecause ?? null)
      : null;
  // The text a connector proposal was distilled from. Verbatim-checked against
  // the source and secret-redacted before it was staged, so it is safe to show.
  const connectorQuote =
    connector && item.source === "recommendation"
      ? (item.recommendation.provenance?.sourceQuote ?? null)
      : null;
  const FromIcon = item.from.icon;
  const isGroup = groupCount > 1;
  const stacked = onUnstack !== undefined;
  const bodyShape = isBodyShape(item);

  const [edited, setEdited] = useState<EditableValues>(() =>
    initialEditable(item, scopeOverride),
  );
  const [dismissOpen, setDismissOpen] = useState(false);

  /**
   * Editing is a mode you enter, not what expanding means. It lives on the row
   * because the header has to know: while reading, the headline un-truncates and
   * is the only copy of the claim; while editing, the field below is that copy
   * and the headline goes back to one truncating line.
   */
  const [isEditing, setIsEditing] = useState(false);

  // Closing a row puts it back in read mode. Otherwise re-opening it later
  // lands in an editor nobody asked for, on a queue swept with `j`/`k`.
  useEffect(() => {
    if (!expanded) setIsEditing(false);
  }, [expanded]);

  // Keep the keyboard cursor on screen. The list is a page-scrolled `ul`, so a
  // `j` past the fold would otherwise move a cursor nobody can see.
  const rowRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    if (focused) rowRef.current?.scrollIntoView({ block: "nearest" });
  }, [focused]);

  // Part E: `2mo`, not "about 2 months ago". The meta line now carries five
  // tokens on one truncating row, so the full timestamp moves to `title=`.
  const ageLabel = compactAge(item.createdAt);
  const exactAge = formatDistanceToNow(new Date(item.createdAt), {
    addSuffix: true,
  });
  const rec = item.source === "recommendation" ? item.recommendation : null;
  const sourceUrl = safeHttpUrl(rec?.sourceUrl);

  // A commit needs something to commit: an empty body/name would write a blank
  // atom. Only the OPEN row can be in that state - a collapsed row commits what
  // it was captured with, which is never empty.
  const canCommit = bodyShape
    ? !isUnderMinLength(edited.body, EDITED_BODY_MIN)
    : edited.name.trim().length > 0;

  /**
   * Re-checks the body the reviewer typed, before it commits.
   *
   * The capture-time detector scored the body as captured, and the inline editor
   * sends the edited body straight into `approveMutation` with no undo window, so
   * a rewrite is otherwise unchecked. The endpoint takes `?body=` for this.
   *
   * It is debounced on a settled body, never per keystroke: the endpoint runs a
   * lexical pool scan and may spend an LLM rerank, so a per-keystroke query would
   * bill a classifier call per character.
   */
  const editedBody = edited.body.trim();
  const debouncedBody = useDebounce(editedBody, 600);
  const checksThisEditor =
    editable &&
    expanded &&
    isEditing &&
    bodyShape &&
    !isGroup &&
    item.source === "recommendation";
  const contradictionsEnabled = checksThisEditor && debouncedBody.length >= 5;

  const { data: contradictions, isFetching: contradictionsFetching } =
    useRecommendationContradictions(
      item.source === "recommendation" ? item.recommendation.id : null,
      {
        body: debouncedBody,
        scopeLevel: edited.scopeLevel,
        spaceId: edited.spaceId || undefined,
      },
      contradictionsEnabled,
    );

  /**
   * WARN and BLOCK only, and that is the load-bearing restraint.
   *
   * The `RISKY_COMMAND` git arm has low precision, which is why it is
   * off by default: a surface that
   * interrupts at the corpus's base rate spends the reviewer's attention until
   * they stop reading it. A `POTENTIAL` candidate is below the line the server
   * itself draws, and it must never stop a commit.
   */
  const blocking = contradictionsEnabled
    ? (contradictions?.candidates.find(
        (c) => c.severity === "WARN" || c.severity === "BLOCK",
      ) ?? null)
    : null;

  // The check is not yet about the body on screen: the debounce has not caught
  // up with the last keystroke, or the query for it is still out. Approve waits
  // through this (shown as a spinner) rather than judging an older body.
  const contradictionCheckPending =
    checksThisEditor &&
    editedBody.length >= 5 &&
    (debouncedBody !== editedBody || contradictionsFetching);

  // The candidate the reviewer is being asked about. Held in state rather than
  // read live off `blocking` so that a debounced refetch landing mid-decision
  // cannot swap the rule under the buttons. Held for one body: a reworded body
  // drops it, so the next Approve runs the check again instead of treating the
  // old answer as consent to commit the new words.
  const [heldFor, setHeldFor] = useState<{
    candidate: ContradictionCandidate;
    body: string;
  } | null>(null);
  const held = heldFor?.body === editedBody ? heldFor.candidate : null;
  const setHeld = (candidate: ContradictionCandidate | null): void =>
    setHeldFor(candidate ? { candidate, body: editedBody } : null);
  const routeToOwner = useRouteToOwner();

  // Approve commits on every collapsed row, connector rows included. The editor
  // is one click away on the chevron to retarget or reword first.
  const handleApproveClick = () => {
    if (isGroup || !expanded) {
      onApprove();
      return;
    }
    if (!canCommit || contradictionCheckPending) return;
    // Hold the commit and ask. Nothing is written: the proposal stays
    // PENDING and the editor stays open, so the reviewer can reword until it no
    // longer collides and press Approve again.
    if (blocking && !held) {
      setHeld(blocking);
      return;
    }
    onApprove(edited);
  };

  // The row's `Space ▾` writes to two places at once, on purpose: the page (so
  // the batch and the quick approve carry the pick) and this row's editor (so
  // expanding it does not show a scope the write will not use).
  const handleScopeChange = (next: ScopeOverride) => {
    onScopeChange(next);
    setEdited((prev) => ({
      ...prev,
      scopeLevel: next.scopeLevel,
      spaceId: next.spaceId ?? "",
    }));
  };

  // The Space column for a row the picker cannot speak for: one the reader
  // cannot manage, or a fan-out whose rows each carry their own Space.
  const spaceText = (
    <span className="truncate">
      {item.scopeLabel ?? <span className="text-text-tertiary">—</span>}
    </span>
  );

  /**
   * The end date, as a mark at the end of the claim rather than a token on a
   * meta line, the way `/knowledge` hangs Draft and Archived off a title. It
   * stays on the collapsed row because it changes what Approve means: a rule
   * that retires itself on Thursday is a smaller thing to say yes to.
   */
  const expiresLabel = item.expiresOn
    ? `Expires ${format(parseISO(item.expiresOn), "MMM d")}`
    : null;

  /** What left the collapsed row, said once in the open one. */
  const openMeta = metaLine([
    item.provenance,
    item.writtenOn ? `written ${item.writtenOn}` : null,
    item.contributorCount > 0
      ? `${item.contributorCount} ${item.contributorCount === 1 ? "dev" : "devs"}`
      : null,
    `added ${exactAge}`,
  ]);

  /**
   * The row's text, and - since the expansion stopped re-printing it - **the
   * only copy of it on screen.**
   *
   * So it has to be the copy Approve will commit, not the one that arrived.
   * `item.headline` is a snapshot of the payload; `edited` is what the reviewer
   * has since typed. They are identical until someone edits, and reading from
   * `edited` is what keeps the header honest afterwards - otherwise a corrected
   * claim would show its original wording the moment you left the editor.
   */
  const headlineText =
    (bodyShape ? edited.body.trim() : edited.name.trim()) || item.headline;
  const subtitleText = bodyShape
    ? item.subtitle
    : edited.description.trim() || item.subtitle;

  /** Read mode: the header carries the claim in full. Edit mode: the field does. */
  const headerUnfurled = expanded && !isEditing;

  /**
   * A collapsed rule row leads with its first sentence, not its first 130
   * characters. `leadSentence` returns a prefix of the same string, never a
   * paraphrase, so the collapsed and open rows stay one copy of the text.
   */
  const rawLead = headerUnfurled ? headlineText : leadSentence(headlineText);
  /**
   * The collapsed line, with its "there is more" marker already in the string.
   * The marker is part of the text, not a sibling `<span>`, so a lead too wide
   * for the row shows one ellipsis, not CSS's ellipsis plus the marker. The
   * sentence's full stop comes off before the marker goes on.
   */
  const lead =
    headerUnfurled || rawLead.length >= headlineText.trim().length
      ? rawLead
      : `${rawLead.replace(/\.$/, "")} …`;

  const dismissBody =
    item.source === "recommendation"
      ? t(`recommendations.dismissConfirm.${item.recommendation.type}`, {
          defaultValue: "Dismiss this suggestion?",
        })
      : "Archive this draft? You can restore it from its page later.";
  const dismissText = stacked
    ? `${dismissBody} This dismisses all ${groupCount} similar suggestions.`
    : isGroup
      ? `${dismissBody} This dismisses it for all ${groupCount} Spaces.`
      : dismissBody;

  // The rail is always drawn as quiet icons; hover or focus brings it to full
  // strength, and it is pinned there while the row is focused (keyboard cursor)
  // or expanded (its Approve is the commit). `focused` is needed because `j`/`k`
  // move React state, not DOM focus, so `focus-within` never fires for them.
  const railPinned = focused || expanded;

  /**
   * Whether a shift-click on this row is the RANGE gesture.
   *
   * `isTypingTarget` is the same guard the `j`/`k`/`a`/`d` keys use, and it
   * is here for the same reason: an expanded row is an inline EDITOR, and
   * shift-click inside a textarea is how you extend a text selection. Claiming
   * that click would make the one row on the page you are allowed to type in
   * the one row where selecting a phrase silently ticks four rules instead.
   */
  const rangeSelects = (event: { shiftKey: boolean; target: EventTarget }) =>
    editable && event.shiftKey && !isTypingTarget(event.target);

  /**
   * Which selection gesture a click carries, or `undefined` for an ordinary
   * click that should go on to expand the row.
   *
   * ⌘/Ctrl-click is the other half of shift-click: untick one. The
   * range only ever unions, by design, so a twenty-row sweep you wanted
   * nineteen of had no way back except the checkbox or `x` on the focused row -
   * and `x` only reaches the row the keyboard is on, which is never the row the
   * mouse just swept past. Shift is tested first on purpose: ⇧⌘-click is a
   * range, not both gestures firing on one click.
   */
  const selectionGesture = (event: {
    shiftKey: boolean;
    metaKey: boolean;
    ctrlKey: boolean;
    target: EventTarget;
  }): (() => void) | undefined => {
    if (rangeSelects(event)) return onShiftSelect;
    // The same `isTypingTarget` guard, for the same reason: ⌘-click inside the
    // inline editor is a caret move, not a selection.
    if (!editable || isTypingTarget(event.target)) return undefined;
    return event.metaKey || event.ctrlKey ? onToggleSelect : undefined;
  };

  return (
    <li
      ref={rowRef}
      // Touching any control in a row moves the keyboard cursor onto it, so the
      // two input modes address the same row instead of drifting apart. Bound to
      // real focus rather than to a click: a `<li>` is not an interactive
      // element, and the thing worth tracking is where the user actually is.
      onFocusCapture={onFocusRow}
      // Shift-click's DEFAULT is to extend the browser's text selection, and
      // a queue of rule bodies goes blue behind the rows you just ticked. The
      // extension happens on mousedown, so that is where it has to be refused.
      onMouseDownCapture={(event) => {
        if (rangeSelects(event)) event.preventDefault();
      }}
      // Capture, not bubble. The checkbox, the disclosure button and the
      // whole action rail are real controls inside this row, so a bubble-phase
      // handler would run after theirs: ⌘-clicking the chevron would expand the
      // row and toggle the tick on top of it, which is one gesture doing two
      // things. Intercepting on the way down means the modifier claims the
      // click outright, wherever in the row it landed.
      onClickCapture={(event) => {
        const gesture = selectionGesture(event);
        if (!gesture) return;
        event.preventDefault();
        event.stopPropagation();
        gesture();
      }}
      className={cn(
        "group relative flex flex-col gap-2 py-2 pl-4 pr-3 hover:bg-neutral-100",
        selected && "bg-selected-row hover:bg-selected-row",
      )}
    >
      {/* The keyboard cursor. A rail, not a ring: on a dense list a ring reads
          as selection, and selection already has a background of its own - two
          states competing for the same visual language is how a sweep loses
          track of where it is. */}
      <span
        aria-hidden
        data-testid="review-row-cursor"
        className={cn(
          "absolute left-0 top-1 bottom-1 w-0.5 rounded-full bg-primary transition-opacity",
          focused ? "opacity-100" : "opacity-0",
        )}
      />

      {/* One line, in /knowledge's columns (see `review-columns.tsx`). A click on
          any cell that is not a control opens the row. The handler is bound to
          this grid, not the `<li>`, so a click in the open editor does not close
          the row. */}
      {/* `role="presentation"`: this grid is a wider MOUSE target for the
          title's `<button>`, which is the row's keyboard and screen-reader
          path. It holds other controls, so it cannot be a button itself. */}
      <div
        role="presentation"
        className={cn(REVIEW_ROW_GRID, "cursor-pointer")}
        onClick={(event) => {
          const target = event.target as HTMLElement;
          // React bubbles through portals, so a click in the Dismiss
          // popover or the Space menu arrives here too. Neither is inside
          // this grid in the DOM, and neither should open the row.
          if (!event.currentTarget.contains(target)) return;
          if (target.closest("button, a, input, textarea, [role='combobox']")) {
            return;
          }
          onToggleExpand();
        }}
      >
        {/* The gutter is reserved whether or not a checkbox lands in it,
            so manageable and un-manageable rows in a mixed queue share one
            left edge. */}
        <div className={REVIEW_CELL}>
          {/* Only manageable rows are selectable: the bulk bar must never be
              able to offer an action the single row refuses. */}
          {editable && (
            <Checkbox
              checked={selected}
              onCheckedChange={onToggleSelect}
              aria-label={`Select ${item.headline}`}
            />
          )}
        </div>

        <div className="min-w-0">
          {/* The disclosure, and the keyboard's way into the row. It holds
              only the claim: the cells beside it include a Space picker, and a
              `<button>` cannot hold another one. */}
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onToggleExpand}
            className="flex w-full min-w-0 items-baseline gap-2 py-1 text-left"
          >
            {/* Expanding un-truncates this line instead of printing a second
                copy of it below. `normalizeRec` sets `headline = rec.body` for
                every rule-shaped row, so the body only carries what the
                collapsed row cannot: the receipt and the way in to editing.
                The claim is plain weight with no curly quotes, as `/knowledge`
                sets it. */}
            <span
              className={cn(
                "min-w-0 text-sm leading-5 text-text-primary",
                headerUnfurled ? "whitespace-pre-wrap break-words" : "truncate",
              )}
            >
              {lead}
            </span>
            {/* A look-alike stack says how many it holds, on the same line and in
                the quietest type the row has. */}
            {stacked && (
              <span
                title={`${groupCount} similar suggestions, stacked into this row`}
                className="shrink-0 text-xs tabular-nums text-text-tertiary"
              >
                {groupCount} similar
              </span>
            )}
            {expiresLabel && (
              <span
                title={`Stops being true on ${item.expiresOn}`}
                className="shrink-0 rounded border border-border px-1.5 py-0.5 text-2xs leading-none text-text-secondary"
              >
                {expiresLabel}
              </span>
            )}
          </button>
          {/* The subtitle (the verbatim span a rule was read out of, or the
              sentence saying what a memory does) and the provenance sentence
              open with the row. A collapsed row is one line. */}
          {expanded && (
            <div className="space-y-0.5 pb-1">
              {/* Read mode only: while editing, a memory's
                  description is a field below, and this would be its copy. */}
              {headerUnfurled && subtitleText && (
                <p className="whitespace-pre-wrap break-words text-xs text-text-secondary">
                  {subtitleText}
                </p>
              )}
              <p className="text-xs text-text-tertiary">
                {openMeta.charAt(0).toUpperCase() + openMeta.slice(1)}
              </p>
            </div>
          )}
        </div>

        {/* At every width: the kind is how a reader sorts the queue by eye, and
            the badge is narrow. */}
        <div className={REVIEW_CELL}>
          <KindBadge kind={meta.badge} label={meta.label} />
        </div>

        {/* The cell is the subject of `item.provenance`, cut to fit, and the
            tooltip is the whole sentence. A plain trigger, not a `<button>`: the
            grid's click handler skips buttons, and the cell has to stay part of
            the row's mouse target. The open row prints the same sentence, so
            nothing here is hover-only. A screen reader gets it from the
            `sr-only` span, so the cell has no native `title` (two tooltips). */}
        <Tooltip>
          <TooltipTrigger asChild>
            <div
              className={cn(
                REVIEW_CELL,
                REVIEW_WIDE_CELL,
                "gap-1.5 text-sm text-text-secondary",
              )}
            >
              {FromIcon && <FromIcon className="size-3.5 shrink-0" />}
              <span className="truncate">{item.from.label}</span>
              <span className="sr-only" data-from-sentence="">
                {item.provenance}
              </span>
            </div>
          </TooltipTrigger>
          <TooltipContent
            side="top"
            sideOffset={6}
            className="max-w-80 break-words text-xs"
          >
            {item.provenance.charAt(0).toUpperCase() + item.provenance.slice(1)}
          </TooltipContent>
        </Tooltip>

        <div
          className={cn(
            REVIEW_CELL,
            REVIEW_WIDE_CELL,
            "text-sm text-text-secondary",
          )}
        >
          {/* A group's rows each carry their own Space - one control cannot
              speak for them, so the fan-out keeps its "Platform +N" label. */}
          {editable && !isGroup ? (
            <RowScopePicker
              value={
                scopeOverride ?? {
                  scopeLevel: edited.scopeLevel,
                  spaceId: edited.spaceId || null,
                }
              }
              retargeted={!!scopeOverride}
              onChange={handleScopeChange}
              headline={item.headline}
              fallback={spaceText}
            />
          ) : (
            spaceText
          )}
        </div>

        <div
          className={cn(
            REVIEW_CELL,
            REVIEW_WIDE_CELL,
            "justify-end text-sm tabular-nums text-text-tertiary",
          )}
          title={exactAge}
        >
          {ageLabel}
        </div>

        {/* The action rail, in a column of its own, so it never covers or
            reflows a cell. See `railPinned` for when it is at full strength. */}
        <div className={cn(REVIEW_CELL, "justify-end")}>
          {editable && (
            <div
              data-review-actions=""
              className={cn(
                "flex items-center gap-1 transition-opacity",
                // Quiet at rest, full strength with the row's hover or focus.
                // `group-[:not(:hover):not(:focus-within)]` is the row at rest.
                !railPinned &&
                  "group-[:not(:hover):not(:focus-within)]:opacity-60",
              )}
            >
              {/* Green and red icons with no fill. The page's weight stays the
                  bulk bar's and the keys' (`a`, `d`). */}
              <ActionTooltip
                label={isGroup ? "Approve all" : "Approve"}
                shortcut="A"
              >
                <Button
                  variant="success-ghost"
                  size="icon-sm"
                  aria-label={isGroup ? "Approve all" : "Approve"}
                  onClick={handleApproveClick}
                  disabled={expanded && !isGroup && !canCommit}
                  // The check is catching up with the last keystroke: a
                  // spinner and a swallowed click, so a press is never judged
                  // against older words, nor silently ignored.
                  loading={contradictionCheckPending}
                >
                  {!contradictionCheckPending && (
                    <Check className="!size-3.5" />
                  )}
                </Button>
              </ActionTooltip>

              <Popover open={dismissOpen} onOpenChange={setDismissOpen}>
                <ActionTooltip
                  label={isGroup ? "Dismiss all" : "Dismiss"}
                  shortcut="D"
                >
                  <PopoverTrigger asChild>
                    <Button
                      variant="destructive-ghost"
                      size="icon-sm"
                      aria-label={isGroup ? "Dismiss all" : "Dismiss"}
                    >
                      <X className="!size-3.5" />
                    </Button>
                  </PopoverTrigger>
                </ActionTooltip>
                <PopoverContent
                  align="end"
                  className="w-[260px] rounded-lg border-neutral-200"
                >
                  <p className="text-sm text-text-secondary">{dismissText}</p>
                  <div className="mt-3 flex justify-end gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setDismissOpen(false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      onClick={() => {
                        onDismiss();
                        setDismissOpen(false);
                      }}
                    >
                      {isGroup ? "Dismiss all" : t("recommendations.dismiss")}
                    </Button>
                  </div>
                </PopoverContent>
              </Popover>
            </div>
          )}
        </div>
      </div>

      {expanded && (
        <div className={cn("space-y-3 pb-1", ROW_TEXT_GUTTER)}>
          {/* the question this row is asking, first. */}
          {heldBecause && (
            <p className="text-xs text-text-secondary">
              Waiting because {heldBecause}
            </p>
          )}
          {/* The connector permalink lives here now rather than on every
              collapsed row: the leading logo and the provenance token already
              name the source, so the LINK is only worth its line once someone
              has opened the row to check the claim. */}
          {/* Above the link, as on `/knowledge`: the quote is what the claim
              rests on, the link is where to check it. Without it an approver
              saw a paraphrase and had to open the source to trust it. */}
          {connectorQuote && <ConnectorQuote quote={connectorQuote} />}
          {connector && sourceUrl && (
            <a
              href={sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex w-fit items-center gap-1 text-xs text-text-secondary hover:text-text-primary hover:underline"
            >
              <connector.icon className="!size-3" />
              Open in {connector.label}
            </a>
          )}

          {item.source === "draft-convention" && (
            <SourceQuote convention={item.convention} />
          )}

          {/* The agent's own receipt, in the slot the document receipt uses,
              because they answer the same question and only one of them is
              ever present on a given row. */}
          {captureEvidence && (
            <CaptureEvidence
              evidence={captureEvidence}
              saidBy={saidBy}
              saidOn={
                item.source === "recommendation"
                  ? item.recommendation.createdAt
                  : null
              }
            />
          )}

          <ExpandedBody
            item={item}
            isGroup={isGroup}
            bodyShape={bodyShape}
            editable={editable}
            edited={edited}
            isEditing={isEditing}
            onChange={setEdited}
            onEdit={() => setIsEditing(true)}
          />

          {/* A stack is a guess that its rows say one thing. This is the way out
              when they do not: the rows take the stack's place in the list,
              each with its own actions. */}
          {onUnstack && (
            <Button
              variant="ghost"
              size="sm"
              onClick={onUnstack}
              className="-ml-2.5"
            >
              <UnfoldVertical />
              Review one by one
            </Button>
          )}

          {/* The held commit. Below the editor rather than over it: the
              reviewer's next move is usually to REWORD, and a surface that
              covered the field they need would force a cancel first. */}
          {held && (
            <ContradictionDecision
              candidate={held}
              busy={routeToOwner.isPending}
              onSupersede={() => {
                setHeld(null);
                onApprove(edited);
              }}
              onRoute={() => {
                if (item.source !== "recommendation") return;
                routeToOwner.mutate(
                  {
                    recommendationId: item.recommendation.id,
                    incumbentId: held.id,
                  },
                  { onSuccess: () => setHeld(null) },
                );
              }}
              onCancel={() => {
                // Nothing is written. The proposal stays PENDING and the
                // editor stays open, so the gesture is repeatable: the reviewer
                // rewords and presses Approve again. A cancel that dismissed
                // would suppress the body hash (`createProposal` refuses to
                // resurrect a dismissed rule), turning "let me think" into a
                // decision nobody took.
                setHeld(null);
              }}
            />
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Provenance: the receipt under a rule the extractor read out of a document.
 *
 * A thin adapter over the shared `_components/source-quote.tsx`. The body of
 * this component moved there when `/knowledge`'s Origin block needed the same
 * receipt: the inbox showed it at the approval gate and the library showed
 * nothing afterwards, which is exactly backwards.
 */
function SourceQuote({ convention }: { convention: Convention }) {
  const source = convention.knowledgeSource;
  if (!source) return null;
  return <SharedSourceQuote source={source} quote={convention.context} />;
}

/**
 * The expanded panel: read by default, edit one level deeper.
 *
 * Read mode renders almost nothing. The headline above un-truncates when the
 * row opens, and this panel carries only what the collapsed row cannot: an
 * entity's `content` and the way in to editing. The receipt (`<SourceQuote />`)
 * and the connector permalink are siblings, rendered by `InboxRow`.
 *
 * There is no scope field here. The rail's picker already writes to both the
 * page and this row's editor (see `handleScopeChange`), and a workspace with no
 * Spaces has only the scope every row already has.
 */
function ExpandedBody({
  item,
  isGroup,
  bodyShape,
  editable,
  edited,
  isEditing,
  onChange,
  onEdit,
}: {
  item: InboxItem;
  isGroup: boolean;
  bodyShape: boolean;
  editable: boolean;
  edited: EditableValues;
  isEditing: boolean;
  onChange: (next: EditableValues) => void;
  onEdit: () => void;
}) {
  // A fan-out group's rows share one body across several Spaces, so editing it
  // here would silently rewrite all of them from a row that shows one.
  const canEdit = editable && !isGroup;

  if (!isEditing) {
    return (
      <div className="space-y-2">
        {/* An entity's `content` is the only part of it that never reaches the
            collapsed row - its name is the headline and its description is the
            subtitle, both of which are right there above this. */}
        {!bodyShape && edited.content && (
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-text-secondary">
            {edited.content}
          </p>
        )}

        {canEdit && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onEdit}
            className="-ml-2.5"
          >
            <Pencil />
            Edit before approving
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {bodyShape ? (
        <div className="flex flex-col gap-1">
          {/* No visible label. The meta line one row up already says `Gotcha` /
              `Rule`, and a third naming of the same thing directly above
              the text itself is the exact complaint. The name the field
              still needs is the one screen readers use. */}
          <AutoGrowTextarea
            id={`edit-body-${item.key}`}
            aria-label={
              item.kind === "MEMORY" ? `${FACT_LABEL} text` : "Rule text"
            }
            aria-describedby={
              isUnderMinLength(edited.body, EDITED_BODY_MIN)
                ? `edit-body-min-${item.key}`
                : undefined
            }
            value={edited.body}
            onValueChange={(body) => onChange({ ...edited, body })}
            maxLength={LEARNING_BODY_MAX}
          />
          {/* Approve is disabled under 5 characters, so the rule shows under the
              field until it is met. */}
          <MinLengthHint
            id={`edit-body-min-${item.key}`}
            value={edited.body}
            min={EDITED_BODY_MIN}
          />
          {/* A counter is a warning, so it appears only near the limit. Shown on
              every open row it would hide a real warning at 7900. */}
          {edited.body.length >= LEARNING_BODY_MAX * 0.9 && (
            <span className="text-right text-xs tabular-nums text-text-tertiary">
              {edited.body.length}/{LEARNING_BODY_MAX}
            </span>
          )}
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`edit-name-${item.key}`} className="text-xs">
              Name
            </Label>
            <Input
              id={`edit-name-${item.key}`}
              value={edited.name}
              onChange={(e) => onChange({ ...edited, name: e.target.value })}
              maxLength={100}
              className="h-8"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`edit-desc-${item.key}`} className="text-xs">
              Description
            </Label>
            <AutoGrowTextarea
              id={`edit-desc-${item.key}`}
              value={edited.description}
              onValueChange={(description) =>
                onChange({ ...edited, description })
              }
              maxLength={500}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`edit-content-${item.key}`} className="text-xs">
              Content
            </Label>
            <AutoGrowTextarea
              id={`edit-content-${item.key}`}
              value={edited.content}
              onValueChange={(content) => onChange({ ...edited, content })}
            />
          </div>
        </>
      )}
    </div>
  );
}
