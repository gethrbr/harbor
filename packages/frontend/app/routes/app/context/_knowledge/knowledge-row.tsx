// One row for every kind of knowledge.
//
// Presentational on purpose: every mutation is the caller's, so the row does
// not need to know which of the four `use*Mutation` families its entity
// belongs to. That lets one component serve rules, always-on rules, memories
// and sources without a branch per action.

import { useId } from "react";

import { Link as LinkIcon, MoreHorizontal, RefreshCw } from "lucide-react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

import { KindBadge } from "./kind-badge";
import { KIND_ICON } from "./kind-visuals";
import {
  KIND_LABELS,
  type KnowledgeRow,
  type SpaceLabel,
  spaceLabel,
  spaceSentence,
} from "./knowledge-rows";
import { SourceState } from "./source-state";
import { formatAge } from "./usage-cells";

/**
 * No badge on an ACTIVE row. On a list filtered to ACTIVE by default, a status
 * dot would be green on every row: a colour that varies with nothing. A row
 * says something only when it is not live.
 */
const STATUS_BADGE: Partial<Record<KnowledgeRow["status"], string>> = {
  DRAFT:
    "border-[hsl(var(--certainty-yellow-text))]/40 text-[hsl(var(--certainty-yellow-text))]",
  ARCHIVED: "border-border text-text-tertiary",
};

/**
 * The Space column hides below `md`, like the usage columns (`USAGE_COLUMN`),
 * so the sentence gets the width on a phone. One class for the head, the cell
 * and the skeleton's; the `<col>` in `knowledge.tsx` carries the
 * `table-column` twin.
 */
export const SPACE_COLUMN = "hidden md:table-cell";

/**
 * The Added column. A rule nobody got last month is dead weight if it is a
 * year old and untested if it arrived yesterday, so the row shows its age.
 * Hidden below `md` with the usage columns.
 */
export const ADDED_COLUMN = "hidden md:table-cell";

export interface KnowledgeRowAction {
  readonly label: string;
  readonly onSelect: () => void;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
}

/**
 * A row's title, clipped to something an assistive-tech user can listen to.
 *
 * These titles are rule and memory BODIES - the same paragraphs the visible row
 * clamps to two lines. Accessible names are announced whole, so the visual clamp
 * has to have an audible counterpart or the accessible experience is strictly
 * worse than the visual one.
 */
const ACCESSIBLE_LABEL_CHARS = 80;

function labelFor(title: string): string {
  const flat = title.replace(/\s+/g, " ").trim();
  return flat.length > ACCESSIBLE_LABEL_CHARS
    ? `${flat.slice(0, ACCESSIBLE_LABEL_CHARS)}…`
    : flat;
}

/**
 * The Space column, for a row that may be filed in more than one.
 *
 * A rule's reach is a set (`Convention.spaceIds`), so the cell shows the
 * first name and a `+N` that opens a tooltip with all of them. It is a Radix
 * tooltip, not a `title`: a native tooltip cannot be styled, waits about a
 * second and never appears for a keyboard user. The trigger takes a tab stop
 * only when there is a second Space to reveal.
 */
function SpaceCell({ space }: { space: SpaceLabel }) {
  const label = (
    <span className="flex items-baseline gap-1 text-sm text-text-secondary">
      {/* Only the NAME truncates. `+2` is `shrink-0` on purpose: it is the half
          of this cell that cannot be inferred, so a narrow column eats the name
          before it eats the count. */}
      <span className="truncate">{space.text}</span>
      {space.extra > 0 && (
        <span className="shrink-0 tabular-nums text-text-tertiary/70">
          +{space.extra}
        </span>
      )}
    </span>
  );

  if (space.extra === 0) return label;

  return (
    // The provider is HERE rather than around the table, because this row is
    // also rendered on its own (`knowledge-row.gesture.test.tsx`) and Radix
    // throws without one. It costs nothing on the rows that never open a
    // tooltip - they return above.
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        {/* Radix's own trigger, a real `<button>`, rather than `asChild` over
            a `tabIndex`-ed span: an assistive technology announces it.
            `cursor-default`: it reveals, it does not act. It keeps the
            Button's focus outline so a keyboard user sees the tab stop. */}
        <TooltipTrigger
          aria-label={spaceSentence(space)}
          className="flex min-w-0 max-w-full cursor-default rounded-sm text-left outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {label}
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6} className="max-w-56 text-xs">
          <p className="mb-1 text-[11px] uppercase tracking-wide text-text-tertiary">
            Filed in
          </p>
          <ul className="flex flex-col gap-0.5">
            {space.names.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
          {/* The tree only names Spaces this reader can read, so a target can
              arrive anonymous. It is counted rather than dropped - see
              `spaceLabel`. */}
          {space.unnamed > 0 && (
            <p className="mt-1 text-[11px] text-text-tertiary">
              and {space.unnamed} more{" "}
              {space.unnamed === 1 ? "Space" : "Spaces"} you cannot see
            </p>
          )}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function KnowledgeListRow({
  row,
  editable,
  canOpen,
  selectable,
  selected,
  onToggleSelect,
  onShiftSelect,
  onOpen,
  href,
  actions,
  isBusy,
  columns,
  note,
}: {
  row: KnowledgeRow;
  editable: boolean;
  /**
   * May this row be opened. Separate from editing: the body is the rule, so
   * a person or viewer must be able to read the rest of it, and the panel
   * behind the click is mostly facts nobody edits. `editable` still gates the
   * checkbox and the `⋯` menu; this gates only the click.
   */
  canOpen: boolean;
  /**
   * Whether this kind can take part in a bulk action at all. Separate from
   * `editable`: the caller's toggle only adds kinds in its `BULK_KINDS` set,
   * so a checkbox on an always-on or source row would never check.
   */
  selectable: boolean;
  selected: boolean;
  onToggleSelect: () => void;
  /**
   * Shift-click anywhere on the row: select it, and everything between it and
   * the anchor (see `useRangeSelect`).
   *
   * Passed as a bare callback rather than an `(event) => void`, because the
   * row is the one that has to decide the gesture happened at all: a plain
   * click here OPENS the drawer, so the modifier is what separates "read this"
   * from "tick this" and the row cannot hand that judgement upward.
   */
  onShiftSelect: () => void;
  onOpen: () => void;
  /**
   * Where the row opens, when that is a page rather than a drawer (a how-to).
   * The title is then a real link, so ⌘-click and middle-click open a tab;
   * the rest of the row still goes through `onOpen`.
   */
  href?: string;
  actions: readonly KnowledgeRowAction[];
  isBusy?: boolean;
  /**
   * The `SERVED · CITED · LAST USED` cells. Passed in rather than read here so
   * the row stays ignorant of the measurement endpoint and still renders
   * correctly when the numbers have not arrived.
   */
  columns?: React.ReactNode;
  /** The `Served N times, never changed an answer. [Retire]` line, if earned. */
  note?: React.ReactNode;
}) {
  // One predicate for the checkbox and for the range gesture.
  const isSelectable = editable && selectable;
  const checkboxId = useId();

  /**
   * Which selection gesture a click carries, or `undefined` for an ordinary
   * click that should go on to open the drawer.
   *
   * Shift-click selects a range; ⌘/Ctrl-click unticks one, since a range only
   * ever unions. Shift is tested first so ⇧⌘-click is a range, not both.
   */
  const selectionGesture = (e: {
    shiftKey: boolean;
    metaKey: boolean;
    ctrlKey: boolean;
  }): (() => void) | undefined => {
    if (!isSelectable) return undefined;
    if (e.shiftKey) return onShiftSelect;
    if (e.metaKey || e.ctrlKey) return onToggleSelect;
    return undefined;
  };

  const space = spaceLabel(row);

  const Icon =
    row.kind === "SOURCE" &&
    row.entity.type === "source" &&
    row.entity.data.sourceType === "URL"
      ? LinkIcon
      : KIND_ICON[row.kind];

  return (
    <tr
      className={cn(
        "group",
        // Inset separators: the border sits on the cells and is dropped from
        // the first one, so the hairline starts at the content and the gutter
        // breathes. `border-collapse` (Tailwind preflight) keeps them from
        // doubling up.
        "[&>td]:border-b [&>td]:border-border/60 [&>td:first-child]:border-b-0",
        // Not `last:[&>td]:border-b-0`, which Tailwind reads as `> td:last-child`
        // and would drop the rule from the last cell of every row.
        "[&:last-child>td]:border-b-0",
        // 100ms, not the default 150: this is the *release* half of the press.
        // Anything slower and the fill is still catching up when the drawer
        // opens over it.
        "transition-colors duration-press",
        // `canOpen`, not `editable`: the pointer and the hover fill state
        // that a click does something, which it does for a read-only reader.
        canOpen &&
          cn(
            "cursor-pointer",
            // `neutral-100` at full opacity: it is the app's hover fill, and a
            // fainter one is invisible, so the table would read as static text.
            "hover:bg-neutral-100",
            // A second, deeper step on the press (Apple's guidance: respond on
            // pointer-down, never on release). Hover alone means the row looks
            // identical the whole way through a click, so the ~200ms before the
            // drawer mounts reads as the click not having landed. `active:`
            // fires on pointer-down, so the acknowledgement is immediate and
            // the drawer arriving is confirmation rather than first news.
            "active:bg-neutral-150",
          ),
        // A ticked row says so, with the `selected-row` token. Ordered after
        // the hover rules so a selected row still lightens under the cursor.
        selected && "bg-selected-row hover:bg-selected-row",
        // No new-row wash: a row background is hover, press and selection only.
      )}
      // No `role="button"` and no tab stop. A button cannot hold the checkbox,
      // the Space reveal and the `⋯` this row holds (axe: nested-interactive),
      // so the row is a wider mouse target for the title's `<button>`. Shift-click
      // extends the text selection on mousedown, so it is refused there.
      onMouseDownCapture={(e) => {
        if (isSelectable && e.shiftKey) e.preventDefault();
      }}
      // Capture, not bubble. The checkbox and the `⋯` trigger are real buttons
      // inside this row, so a bubble-phase handler would run after theirs and
      // toggle a ⌘-clicked box back. Intercepting on the way down lets the
      // modifier claim the click outright.
      onClickCapture={(e) => {
        const gesture = selectionGesture(e);
        if (!gesture) return;
        e.preventDefault();
        e.stopPropagation();
        gesture();
      }}
      onClick={(e) => {
        if (!canOpen) return;
        // The title opens the row itself, and the checkbox and the `⋯` are
        // actions of their own: each carries `data-row-action`.
        if ((e.target as HTMLElement).closest("[data-row-action]")) return;
        // A `⋯` menu item lives in a portal, but React still bubbles its click
        // here, so Archive also opened the drawer. Only clicks on the row's own
        // DOM open it.
        if (!e.currentTarget.contains(e.target as Node)) return;
        onOpen();
      }}
    >
      {/* The cell is unconditional even when the box is not, so the column
          keeps its width and rows of different kinds line up. `pl-3 pr-2`
          around a 24px target; `py-0` so the target does not set the row's
          height. */}
      <td className="py-0 pl-3 pr-2 align-middle">
        {isSelectable && (
          // A 24px `<label>` around the 16px box, the smallest pointer target
          // WCAG 2.5.8 allows. A click on the padding is forwarded to the box.
          // `data-row-action` keeps the padding from opening the drawer. The
          // label adds no tab stop.
          <label
            htmlFor={checkboxId}
            data-row-action
            className="flex size-6 cursor-pointer items-center justify-center"
          >
            <Checkbox
              id={checkboxId}
              checked={selected}
              onCheckedChange={onToggleSelect}
              // Truncated. `row.title` IS the rule body here, which runs to
              // full paragraphs, and an unclipped label makes a screen reader
              // announce 600 characters to describe a checkbox.
              aria-label={`Select ${labelFor(row.title)}`}
              // Always drawn: selection is how this table is worked, so the
              // column has to say so before the pointer arrives.
            />
          </label>
        )}
      </td>

      {/* `max-w-0` is what lets `truncate` work in an auto-layout table: a
          cell's minimum width is its content's, so an unbroken line would
          claim its full length and shove every column off the card. Capped at
          zero, the cell takes exactly the width the `<colgroup>` leaves it. */}
      <td className="max-w-0 py-3 pr-6 align-middle">
        <div className="min-w-0">
          {/* One line. Titles are whole rule bodies, and clamping them to two
              lines beside one-line cells makes uneven rows. Every row is the
              same 44px band and the full text is in the drawer. A Draft or
              Archived mark and the busy spinner ride at the end of the line. */}
          <div className="flex min-w-0 items-center gap-2">
            {/* The row's button is its title, as on /review. It holds only the
                sentence, because a `<button>` cannot contain the controls in
                the cells beside it. `data-row-action` keeps the row's own
                handler from opening it a second time. Named like the checkbox
                and the `⋯`, from the clipped title. */}
            {canOpen && href ? (
              <Link
                to={href}
                data-row-action
                aria-label={labelFor(row.title)}
                className="flex min-w-0 rounded-sm text-left text-sm leading-5 text-text-primary outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <span className="truncate">{row.title}</span>
              </Link>
            ) : canOpen ? (
              <button
                type="button"
                data-row-action
                onClick={onOpen}
                aria-label={labelFor(row.title)}
                className="flex min-w-0 rounded-sm text-left text-sm leading-5 text-text-primary outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <span className="truncate">{row.title}</span>
              </button>
            ) : (
              <p className="min-w-0 truncate text-sm leading-5 text-text-primary">
                {row.title}
              </p>
            )}
            {STATUS_BADGE[row.status] && (
              <span
                className={cn(
                  "shrink-0 rounded border px-1.5 py-0.5 text-2xs leading-none",
                  STATUS_BADGE[row.status],
                )}
              >
                {row.status === "DRAFT" ? "Draft" : "Archived"}
              </span>
            )}
            {row.entity.type === "source" && (
              <SourceState source={row.entity.data} busy={isBusy ?? false} />
            )}
            {isBusy && (
              <span className="inline-flex shrink-0 items-center gap-1 text-xs text-text-tertiary">
                <RefreshCw className="size-3 animate-spin" />
                Working…
              </span>
            )}
          </div>
          {note}
        </div>
      </td>

      {/* `align-middle` from here on: every meta cell holds one line, and the
          title is one line too. A row a `DeadWeightNote` grows is the one
          exception, and it reads from its title down. */}
      {/* `leading-none`: the 20px badge is the cell's only line, and on the
          table's 20px line its baseline pushed the row a pixel past 44. */}
      <td className="py-3 pr-4 align-middle leading-none">
        {/* Kind is the one column whose value changes on every row and the
            first thing anyone filters by, so it earns colour (see
            `kind-visuals.ts`). Below `md` the glyph alone, so the sentence
            gets the width; the word stays for a screen reader. */}
        <KindBadge
          kind={row.kind}
          label={KIND_LABELS[row.kind]}
          icon={Icon}
          labelClassName="sr-only md:not-sr-only"
        />
      </td>

      {/* The wording is `spaceLabel`'s and the reveal is `SpaceCell`'s; the
          `<td>` is spacing. */}
      <td className={cn(SPACE_COLUMN, "py-3 pr-4 align-middle")}>
        <SpaceCell space={space} />
      </td>

      {/* How long it has been in the brain, in the compact age "Last used"
          wears; the date is on hover. Right-aligned and muted like the
          numbers beside it. */}
      <td
        className={cn(
          ADDED_COLUMN,
          "py-3 pr-4 text-right align-middle text-sm tabular-nums text-text-tertiary",
        )}
      >
        <time
          dateTime={row.createdAt}
          title={`Added ${new Date(row.createdAt).toLocaleDateString(undefined, { dateStyle: "medium" })}`}
        >
          {formatAge(row.createdAt)}
        </time>
      </td>

      {columns}

      {/* `py-0`: the 28px `⋯` target would otherwise set a 52px row under a
          20px line of text. It centres in the 44px band the title sets. */}
      <td className="py-0 pr-2 align-middle">
        {editable && actions.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                data-row-action
                // Always drawn, quiet at rest: lighten a control, never hide it.
                className="opacity-60 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
                onClick={(e) => e.stopPropagation()}
                aria-label={`Actions for ${labelFor(row.title)}`}
              >
                <MoreHorizontal className="!size-3" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {actions.map((action) => (
                <DropdownMenuItem
                  key={action.label}
                  disabled={action.disabled}
                  className={
                    action.destructive ? "text-destructive" : undefined
                  }
                  onClick={action.onSelect}
                >
                  {action.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </td>
    </tr>
  );
}
