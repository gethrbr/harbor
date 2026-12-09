/**
 * An agent's how-to edit that waits for a person, as a row of Review.
 *
 * Built like the conflict rows (`ConflictInboxRows`), not as a part of the
 * proposal union: it comes from its own read and renders nothing when there is
 * nothing. The server returns only the edits this viewer may decide.
 *
 * Every row has the checkbox and Space picker the other rows have, so "Select
 * all" and the bulk bar cover it. The page owns the selection and the picks;
 * these rows draw them.
 */
import { useMemo, useRef, useState } from "react";

import { Check, X } from "lucide-react";
import { Link } from "react-router";

import { ActionTooltip } from "@/components/ui/action-tooltip";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  type HeldHowToEdit,
  useApproveHowToRevision,
  useHeldHowToEdits,
  useRejectHowToRevision,
} from "@/lib/api/how-tos";
import { howToPath } from "@/lib/constants/routes";
import { cn } from "@/lib/utils";

import {
  REVIEW_CELL,
  REVIEW_ROW_GRID,
  REVIEW_ROW_PADDING,
  REVIEW_WIDE_CELL,
} from "./review-columns";
import {
  buildSearchText,
  heldHowToMatchesReview,
  type ReviewFilterState,
} from "./review-filters";
import { compactAge } from "./row-meta";
import { RowScopePicker, type ScopeOverride } from "./row-scope-picker";
import { heldBecause } from "../_how-tos/how-to-format";
import { KindBadge } from "../_knowledge/kind-badge";

/** The queue's narrowing, as it applies to a held edit. */
export type HeldHowToFilter = Pick<
  ReviewFilterState,
  "query" | "kind" | "source"
>;

/**
 * One key per held edit: a page can have only one, but the key says which.
 * It is the row's key in the page's selection too, so it cannot collide with
 * a proposal's.
 */
export function heldHowToKey(edit: HeldHowToEdit): string {
  return `howto:${edit.howToId}:${edit.version}`;
}

/**
 * The Space an Approve moves the page to: the row's pick, when it is not the
 * page's own. One reading for the row's Approve and the page's batch.
 */
export function heldHowToMoveTo(
  edit: HeldHowToEdit,
  pick: ScopeOverride | undefined,
): string | undefined {
  const spaceId = pick?.spaceId;
  return spaceId && spaceId !== edit.spaceId ? spaceId : undefined;
}

/**
 * The held edits the queue shows under `filter`, or all of them without one.
 * One derivation for the rows, the page's counts and its selection, so the
 * empty state and "Select all" cannot disagree with the list.
 */
export function useShownHeldHowToEdits(
  filter?: HeldHowToFilter,
): HeldHowToEdit[] {
  const { data } = useHeldHowToEdits();
  // The filter's strings, not its object: the page builds a new one each render.
  const query = filter?.query;
  const kind = filter?.kind;
  const source = filter?.source;
  return useMemo(() => {
    const all = data ?? [];
    if (query === undefined || kind === undefined || source === undefined) {
      return all;
    }
    return all.filter((edit) =>
      heldHowToMatchesReview(buildSearchText([edit.title, edit.whenToUse]), {
        query,
        kind,
        source,
      }),
    );
  }, [data, query, kind, source]);
}

/** The page's selection, which a held edit joins like any other row. */
export interface HeldHowToSelection {
  readonly selected: ReadonlySet<string>;
  /** The box. Ticking it is what moves the range's anchor. */
  readonly onToggle: (key: string) => void;
  /** A shift-click on the row: it, and every row back to the anchor. */
  readonly onExtend: (key: string) => void;
  /** The row's own Approve or Decline took it, so it leaves the selection. */
  readonly onDecided: (key: string) => void;
}

function HeldHowToRow({
  edit,
  deciding,
  selected,
  onToggle,
  onExtend,
  pick,
  onPick,
  onApprove,
  onDecline,
}: {
  edit: HeldHowToEdit;
  deciding: boolean;
  /** `undefined` when the page offers no selection: no box is drawn. */
  selected: boolean | undefined;
  onToggle: () => void;
  onExtend: () => void;
  /** The Space picked on this row, held until Approve. */
  pick: ScopeOverride | undefined;
  /** Absent: the Space is a label, as it was before the picker. */
  onPick: ((next: ScopeOverride) => void) | undefined;
  onApprove: () => void;
  onDecline: () => void;
}): React.ReactElement {
  const [declineOpen, setDeclineOpen] = useState(false);
  const from = edit.author?.name ?? null;
  const keeps =
    edit.liveVersion > 0
      ? `Agents keep getting version ${edit.liveVersion}.`
      : "Agents get nothing from this how-to.";
  const selectable = selected !== undefined;
  const moveTo = heldHowToMoveTo(edit, pick);
  const spaceName = <span className="truncate">{edit.spaceName}</span>;

  return (
    <li
      // Shift-click is the range, as on every other row (`InboxRow`). Its
      // default, extending the text selection, happens on mousedown.
      onMouseDownCapture={(event) => {
        if (selectable && event.shiftKey) event.preventDefault();
      }}
      // Capture, so the click is the range and not also the link or a button.
      onClickCapture={(event) => {
        if (!selectable || !event.shiftKey) return;
        event.preventDefault();
        event.stopPropagation();
        onExtend();
      }}
      className={cn(
        "group rounded-lg transition-colors duration-fast hover:bg-accent",
        selected && "bg-selected-row hover:bg-selected-row",
      )}
    >
      <div className={cn(REVIEW_ROW_GRID, REVIEW_ROW_PADDING)}>
        <div className={REVIEW_CELL}>
          {selectable && (
            <Checkbox
              checked={selected}
              onCheckedChange={onToggle}
              aria-label={`Select ${edit.title}`}
            />
          )}
        </div>
        {/* The page holds the whole text and every version: read it there
            before deciding, as nobody should approve steps from a summary. */}
        <Link
          to={howToPath(edit.howToId)}
          className={cn(REVIEW_CELL, "gap-1.5 text-sm leading-5")}
        >
          <span className="shrink-0 font-medium text-text-primary">
            {edit.title}
          </span>
          <span className="truncate text-xs text-text-tertiary">
            Version {edit.version} waits because {heldBecause(edit.heldReason)}.
          </span>
        </Link>
        <span className={REVIEW_CELL}>
          <KindBadge kind="HOW_TO" label="How-to" />
        </span>
        <span
          className={cn(
            REVIEW_CELL,
            REVIEW_WIDE_CELL,
            "text-xs text-text-tertiary",
          )}
        >
          <span className="truncate">
            {from ?? <span className="text-text-tertiary">Unknown</span>}
          </span>
        </span>
        <div
          className={cn(
            REVIEW_CELL,
            REVIEW_WIDE_CELL,
            "text-xs text-text-tertiary",
          )}
        >
          {/* No Workspace entry: a how-to always lives in a Space. */}
          {onPick ? (
            <RowScopePicker
              spaceOnly
              value={{
                scopeLevel: "PROJECT",
                spaceId: moveTo ?? edit.spaceId,
              }}
              retargeted={moveTo !== undefined}
              onChange={onPick}
              headline={edit.title}
              fallback={spaceName}
            />
          ) : (
            spaceName
          )}
        </div>
        <span
          className={cn(
            REVIEW_CELL,
            REVIEW_WIDE_CELL,
            "justify-end text-xs tabular-nums text-text-tertiary",
          )}
          title={new Date(edit.createdAt).toLocaleString()}
        >
          {compactAge(edit.createdAt)}
        </span>
        <div className={cn(REVIEW_CELL, "justify-end")}>
          {/* The pair a proposal row has: green and red, no fill. Approve is
              undone from the page (Revert); Decline cannot be, so it asks. */}
          <div className="flex items-center gap-1 transition-opacity group-[:not(:hover):not(:focus-within)]:opacity-60">
            <ActionTooltip label="Approve">
              <Button
                variant="ghost"
                size="icon"
                className="size-7 text-status-success hover:text-status-success"
                aria-label={`Approve version ${edit.version} of ${edit.title}`}
                disabled={deciding}
                onClick={onApprove}
              >
                <Check className="!size-3.5" />
              </Button>
            </ActionTooltip>
            <Popover open={declineOpen} onOpenChange={setDeclineOpen}>
              <ActionTooltip label="Decline">
                <PopoverTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7"
                    aria-label={`Decline version ${edit.version} of ${edit.title}`}
                    disabled={deciding}
                  >
                    <X className="!size-3.5" />
                  </Button>
                </PopoverTrigger>
              </ActionTooltip>
              <PopoverContent
                align="end"
                className="w-[260px] rounded-lg border-neutral-200"
              >
                <p className="text-sm text-text-secondary">
                  Decline version {edit.version}? {keeps}
                </p>
                <div className="mt-3 flex justify-end gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setDeclineOpen(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant="default"
                    size="sm"
                    onClick={() => {
                      onDecline();
                      setDeclineOpen(false);
                    }}
                  >
                    Decline
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>
      </div>
    </li>
  );
}

/**
 * The held edits, rendered as rows of the review queue. Renders nothing when
 * there are none, while loading, or when the read failed: it is additive to
 * the queue, so its own read must never disturb the rest of the page.
 */
export function HeldHowToRows({
  filter,
  hiddenKeys,
  selection,
  spacePicks,
  onSpacePick,
}: {
  filter?: HeldHowToFilter;
  /** Rows the page's batch has taken, while its Undo is still open. */
  hiddenKeys?: ReadonlySet<string>;
  selection?: HeldHowToSelection;
  /** Each row's `Space ▾` pick, by row key. */
  spacePicks?: ReadonlyMap<string, ScopeOverride>;
  onSpacePick?: (key: string, next: ScopeOverride) => void;
}): React.ReactElement | null {
  const edits = useShownHeldHowToEdits(filter);
  const approve = useApproveHowToRevision();
  const reject = useRejectHowToRevision();
  // Gone the moment it is decided, back if the write fails: the refetch the
  // write triggers is what removes it for good.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  // React does not disable the button until its next render. Keep this lock in
  // a ref so two clicks in that small window cannot approve the same held edit
  // twice: the first request makes it live; the second then sees a stale base
  // version and surfaces a misleading error toast.
  const decidingKeys = useRef<Set<string>>(new Set());

  const hide = (key: string): void => {
    setHidden((prev) => new Set(prev).add(key));
    selection?.onDecided(key);
  };
  const unhide = (key: string): void =>
    setHidden((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });

  const approveEdit = (edit: HeldHowToEdit): void => {
    const key = heldHowToKey(edit);
    if (decidingKeys.current.has(key)) return;
    decidingKeys.current.add(key);
    const spaceId = heldHowToMoveTo(edit, spacePicks?.get(key));
    hide(key);
    approve.mutate(
      {
        howToId: edit.howToId,
        version: edit.version,
        ...(spaceId ? { spaceId } : {}),
      },
      {
        onError: () => {
          decidingKeys.current.delete(key);
          unhide(key);
        },
      },
    );
  };
  const declineEdit = (edit: HeldHowToEdit): void => {
    const key = heldHowToKey(edit);
    if (decidingKeys.current.has(key)) return;
    decidingKeys.current.add(key);
    hide(key);
    reject.mutate(
      { howToId: edit.howToId, version: edit.version },
      {
        onError: () => {
          decidingKeys.current.delete(key);
          unhide(key);
        },
      },
    );
  };

  const shown = edits.filter((edit) => {
    const key = heldHowToKey(edit);
    return !hidden.has(key) && !hiddenKeys?.has(key);
  });
  if (shown.length === 0) return null;

  return (
    <>
      {shown.map((edit) => {
        const key = heldHowToKey(edit);
        return (
          <HeldHowToRow
            key={key}
            edit={edit}
            deciding={approve.isPending || reject.isPending}
            selected={selection ? selection.selected.has(key) : undefined}
            onToggle={() => selection?.onToggle(key)}
            onExtend={() => selection?.onExtend(key)}
            pick={spacePicks?.get(key)}
            onPick={onSpacePick ? (next) => onSpacePick(key, next) : undefined}
            onApprove={() => approveEdit(edit)}
            onDecline={() => declineEdit(edit)}
          />
        );
      })}
    </>
  );
}
