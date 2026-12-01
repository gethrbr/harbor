/**
 * A choice among a few, drawn as pills rather than tabs.
 *
 * The chosen option is a raised capsule (`bg-control-thumb`), not a tinted
 * rectangle; the others stay plain text. The group sits in a bordered track
 * whose 32px outer height matches `FilterPill`. `count` is optional and renders
 * inside the button, so the accessible name stays "Rules 12".
 */
import { useId } from "react";

import { motion, useReducedMotion } from "framer-motion";

import { SPRING_FAST } from "@/lib/motion";
import { cn } from "@/lib/utils";

export interface SegmentedOption {
  key: string;
  label: string;
  /** Optional trailing count. Omit it entirely rather than passing 0. */
  count?: number;
  /**
   * The chosen capsule's colour, for an option whose choice has a consequence
   * the row should show at a glance (`/guardrails`' mode ladder: Block is red,
   * Hold is sand-gold). Omit it for a plain choice.
   *
   * A tint, not a fill: 12% of the colour, a 40% edge and a dark label in the
   * same hue, so a column of them stays quiet.
   */
  tone?: SegmentedOptionTone;
  /** What choosing it does, on hover. */
  title?: string;
}

/** A consequence, never a decoration: controls are Ink. */
export type SegmentedOptionTone = "hold" | "destructive";

/**
 * `raised` puts the chosen one on the card surface, for a row that sits on the
 * page canvas rather than on glass (`bg-background` is the canvas there, so
 * the chosen chip would have no fill). It matches the search field's surface
 * and hairline.
 */
export type SegmentedTone = "neutral" | "raised";

/**
 * Every option's shape and press, in the group and in `segmentedOptionClass`.
 *
 * Apple's guidance: the press is felt on pointer-DOWN, not on release. A plain
 * `<button>` can carry a transform safely; the reason `FilterPill` cannot is
 * that Radix kills pointer events on the body when its listbox opens, so the
 * `:active` never releases.
 */
const OPTION_SHAPE = cn(
  "flex h-7 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-xs",
  "transition-all duration-fast ease-apple active:scale-[0.97]",
  "motion-reduce:transition-none motion-reduce:active:scale-100",
);

/**
 * An option at rest. Hover uses the faint `bg-neutral-100/50`, not the bare
 * `bg-neutral-100` that means "chosen", so a hovered option never looks
 * selected.
 */
const OPTION_AT_REST =
  "border border-transparent text-text-secondary hover:bg-neutral-100/50 hover:text-text-primary active:bg-neutral-150";

/**
 * An option at rest INSIDE the track. No hover fill: the track is already the
 * hover's grey, so a fill there would draw a second, fainter thumb.
 */
const OPTION_IN_TRACK =
  "border border-transparent text-text-tertiary hover:text-text-primary";

/** The chosen capsule's surface. In the group the sliding pill draws it. */
const CHOSEN_FILL: Record<SegmentedTone | SegmentedOptionTone, string> = {
  neutral: "border-border bg-control-thumb",
  raised: "border-border bg-control-thumb",
  hold: "border-mode-hold/40 bg-mode-hold/[0.12]",
  destructive: "border-mode-block/40 bg-mode-block/[0.12]",
};

/** The chosen label, readable on its own fill (5.7:1 or better). */
const CHOSEN_LABEL: Record<SegmentedTone | SegmentedOptionTone, string> = {
  neutral: "text-text-primary",
  raised: "text-text-primary",
  hold: "text-mode-hold-foreground",
  destructive: "text-mode-block-foreground",
};

/**
 * One option's capsule, exported so a multi-select chip row can wear the
 * same shape without bending this component's single-select contract.
 */
export function segmentedOptionClass(
  isActive: boolean,
  tone: SegmentedTone = "neutral",
): string {
  return cn(
    OPTION_SHAPE,
    isActive
      ? cn("border", CHOSEN_FILL[tone], CHOSEN_LABEL[tone])
      : OPTION_AT_REST,
  );
}

/**
 * The chosen option's fill, as one pill that travels, so the state is seen
 * moving from one option to the next.
 *
 * It is per instance because framer matches a `layoutId` globally: a table
 * with one group per row would otherwise share a single pill. `-inset-px`
 * covers the button's 1px border too. It avoids `transition-all` because a CSS
 * transition on `transform` would fight the spring. Reduced motion drops the
 * travel: the pill simply appears on the new option.
 */
function ChosenPill({
  groupId,
  fill,
  reduced,
}: {
  groupId: string;
  fill: string;
  reduced: boolean;
}): React.ReactElement {
  const className = cn("absolute -inset-px rounded-lg border", fill);
  if (reduced) {
    return <span aria-hidden data-segmented-pill className={className} />;
  }
  return (
    <motion.span
      aria-hidden
      data-segmented-pill
      layoutId={`segmented-pill-${groupId}`}
      transition={SPRING_FAST}
      className={cn(className, "transition-colors duration-base ease-apple")}
    />
  );
}

export function SegmentedGroup({
  options,
  active,
  onSelect,
  tone = "neutral",
  disabled = false,
  bare = false,
  label,
  className,
}: {
  options: readonly SegmentedOption[];
  active: string;
  onSelect: (key: string) => void;
  tone?: SegmentedTone;
  /** The whole group, e.g. a choice that cannot change once saved. */
  disabled?: boolean;
  /**
   * No track of its own, for a group that already sits inside a toolbar
   * surface: `/graph`'s floating glass pill IS the track there, and a bordered
   * track inside it is a box in a box, 4px taller than the pill's other h-7
   * buttons.
   */
  bare?: boolean;
  /** Names the group for a screen reader, when the options alone do not. */
  label?: string;
  className?: string;
}): React.ReactElement {
  const groupId = useId();
  const reduced = useReducedMotion() ?? false;

  return (
    <div
      role={label ? "group" : undefined}
      aria-label={label}
      className={cn(
        "flex w-fit items-center gap-0.5",
        !bare && "rounded-xl border border-border bg-control-track p-0.5",
        className,
      )}
    >
      {options.map((option) => {
        const isActive = active === option.key;
        const chosen = option.tone ?? tone;
        return (
          <button
            key={option.key}
            type="button"
            disabled={disabled}
            onClick={() => onSelect(option.key)}
            aria-pressed={isActive}
            title={option.title}
            className={cn(
              OPTION_SHAPE,
              // 26px + the track's 2px padding and 1px hairline each side is
              // FilterPill's 32px.
              "relative",
              !bare && "h-[26px]",
              isActive
                ? cn("border border-transparent", CHOSEN_LABEL[chosen])
                : bare
                  ? OPTION_AT_REST
                  : OPTION_IN_TRACK,
              // A control that shrinks and then does nothing claims the click
              // landed.
              "disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100",
            )}
          >
            {isActive ? (
              <ChosenPill
                fill={CHOSEN_FILL[chosen]}
                groupId={groupId}
                reduced={reduced}
              />
            ) : null}
            {/* `relative` so the text stacks above the pill, which is an
                earlier, absolutely positioned sibling. */}
            <span className="relative">{option.label}</span>
            {option.count !== undefined && (
              <span
                className={cn(
                  "relative tabular-nums text-text-tertiary",
                  isActive && "text-text-secondary",
                  isActive && option.tone && "text-current",
                )}
              >
                {option.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
