// The chrome the detail drawers share: the header, body, footer and the
// settings well, so every drawer keeps one layout. Values come from the design
// system: panel `bg-card`, control widths off the allowed list (`w-[220px]`).

import { useState } from "react";

import { Label } from "@/components/ui/label";
import { SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

import { KIND_ICON, KIND_TEXT, KIND_TINT } from "../_knowledge/kind-visuals";
import { type KnowledgeRowKind } from "../_knowledge/knowledge-rows";

/**
 * The `SheetContent` className every knowledge drawer wears.
 *
 * `bg-card`, not the sheet's default `bg-background`, so the panel does not
 * paint the same grey as the page it floats above. `rounded-2xl` overrides the
 * sheet's `rounded-lg`: a drawer owns a region of the screen, so it takes the
 * surface radius. `overflow-hidden` keeps the opaque footer's square corners
 * inside the rounded panel; the body scrolls inside.
 */
export const KNOWLEDGE_DRAWER_PANEL =
  "!max-w-none w-full sm:w-[560px] !p-0 flex flex-col overflow-hidden bg-card rounded-2xl";

/**
 * The panel's name, and the mark for what kind of thing you opened.
 *
 * `title` is rendered into `SheetTitle`, so sighted and screen-reader readers
 * get the same string. The kind shows as a tinted chip in the hue of the row
 * that opened the panel. The mode belongs in the title (`Edit gotcha`).
 *
 * No entity id is shown: the deep link (`?edit=<entityId>`,
 * `_knowledge/edit-deeplink.ts`) carries the whole id. `pr-14` clears the
 * Sheet's close button at `right-4 top-4`.
 */
export function DrawerHeader({
  kind,
  title,
  /** The one line that says what this panel is for. Creates have one; readings do not. */
  subtitle,
}: {
  kind: KnowledgeRowKind;
  title: string;
  subtitle?: string;
}) {
  const Icon = KIND_ICON[kind];

  return (
    // No `border-b`: the hairline under this header is owned by `DrawerBody`
    // and only shows while content is scrolled under it.
    <header className="flex shrink-0 items-center gap-2.5 px-5 pb-3 pr-14 pt-4">
      <span
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded-lg",
          KIND_TINT[kind],
        )}
      >
        <Icon className={cn("size-3.5", KIND_TEXT[kind])} />
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <SheetTitle>{title}</SheetTitle>
        {subtitle && (
          <p className="text-xs leading-snug text-text-tertiary">{subtitle}</p>
        )}
      </div>
    </header>
  );
}

/**
 * The scrolling body between the header and the footer.
 *
 * It owns the header's hairline: the border fades in on the first pixel of
 * scroll and out at the top, so a panel that fits its viewport shows no divider.
 * `duration-fast` because the divider reacts to a scroll already in progress.
 */
export function DrawerBody({ children }: { children: React.ReactNode }) {
  const [scrolled, setScrolled] = useState(false);

  return (
    <div
      onScroll={(e) => {
        const next = e.currentTarget.scrollTop > 0;
        // React bails out of the re-render when the value is unchanged, so this
        // stays a no-op for all but the two frames that cross the boundary.
        setScrolled((prev) => (prev === next ? prev : next));
      }}
      className={cn(
        "flex flex-1 flex-col gap-5 overflow-y-auto border-t px-5 py-5 transition-colors duration-fast ease-apple",
        scrolled ? "border-border" : "border-transparent",
      )}
    >
      {children}
    </div>
  );
}

/**
 * The footer is a fixed bar: `bg-card` (not translucent, so it does not change
 * with whatever scrolls under it) and a border to separate it.
 */
export function DrawerFooter({ children }: { children: React.ReactNode }) {
  return (
    <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-card px-5 py-3">
      {children}
    </footer>
  );
}

/**
 * A titled band in the body.
 *
 * The heading is plain text, not the uppercase popover eyebrow: stacked down a
 * page-length drawer, eyebrows read as shouting. `title` is optional, since a
 * block whose own content names it (a stat row reading `Served · Cited · Last
 * used`) needs no word above it. The separator alone is the grouping.
 */
export function DrawerSection({
  title,
  subtitle,
  children,
}: {
  title?: string;
  /** The qualification the heading would otherwise swallow - a window, a count. */
  subtitle?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2.5 border-t border-border pt-4">
      {title && (
        <div className="flex flex-col gap-0.5">
          <h3 className="text-sm font-medium text-text-primary">{title}</h3>
          {subtitle && <p className="text-xs text-text-tertiary">{subtitle}</p>}
        </div>
      )}
      {children}
    </section>
  );
}

/**
 * The settings well: the block of `label → control` rows a drawer ends its form
 * with.
 *
 * It is the container that makes a grid of label and control read as rows.
 * `rounded-lg` sits inside the panel's `rounded-2xl` (nesting goes down a
 * tier), and `divide-y` is the row rule. Padding is applied to the direct
 * children, so a block that is not a `DrawerFieldRow` lands on the same gutter.
 */
export function DrawerFields({ children }: { children: React.ReactNode }) {
  return (
    // `shrink-0`: `DrawerBody` is a column flexbox and this item clips
    // (`overflow-hidden`), so without it the well collapses to its borders when
    // the panel overflows.
    <div className="flex shrink-0 flex-col divide-y divide-border overflow-hidden rounded-lg border border-border [&>*]:px-3 [&>*]:py-2.5">
      {children}
    </div>
  );
}

/**
 * A labelled control.
 *
 * A grid, not `justify-between`: stating the track makes the control column
 * align by layout instead of by every control sharing one width.
 */
export function DrawerFieldRow({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_220px] items-center gap-3">
      <Label htmlFor={htmlFor} className="text-xs text-text-tertiary">
        {label}
      </Label>
      {children}
    </div>
  );
}

/**
 * The read-only counterpart of a `Select` inside a {@link DrawerFieldRow}.
 *
 * It occupies the same 220px track as the control it replaces, so the label
 * column does not move between read-only and editable panels.
 *
 * A static value, not a `disabled` Select: a disabled control greys the text it
 * should communicate and keeps a chevron promising a menu that will not open.
 */
export function DrawerReadValue({ children }: { children: React.ReactNode }) {
  return (
    <span className="min-w-0 truncate text-xs text-text-primary">
      {children}
    </span>
  );
}

/**
 * Body prose in the read-only panel, standing where the `Textarea` stands.
 *
 * `whitespace-pre-wrap` keeps the newlines of multi-paragraph bodies, and
 * `leading-relaxed` matches the textarea for several sentences of prose.
 */
export function DrawerReadBody({ children }: { children: React.ReactNode }) {
  return (
    <p className="whitespace-pre-wrap text-sm leading-relaxed text-text-primary">
      {children}
    </p>
  );
}

/** A stack of `label - value` readings. */
export function DrawerFacts({ children }: { children: React.ReactNode }) {
  return <dl className="flex flex-col gap-2 text-xs">{children}</dl>;
}

export function DrawerFact({
  label,
  children,
  /** Numeric values get `tabular-nums`; prose and dates do not. */
  numeric,
}: {
  label: string;
  children: React.ReactNode;
  numeric?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="shrink-0 text-text-tertiary">{label}</dt>
      <dd
        className={cn(
          "min-w-0 text-right text-text-primary",
          numeric && "tabular-nums",
        )}
      >
        {children}
      </dd>
    </div>
  );
}

/** A relative age, for the `Provenance` readings. */
export function formatTimeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(dateStr).toLocaleDateString();
}
