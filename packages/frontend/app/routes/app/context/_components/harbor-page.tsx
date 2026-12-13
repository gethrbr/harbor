/**
 * The page kit for Harbor's own screens (Guardrails, Handoffs, Harbor rules,
 * New learnings, a how-to, Graph) in the knowledge manager's look
 * (docs/open-source/KM_LOOK_SPEC.md): the primary action sits in the 44px
 * header through `PageBar`, which also names the page; the body opens with
 * one plain line, as every page in the app;
 * sections are 36px muted group headers with a count, never bordered cards;
 * lists are 36px one-line rows with their meta on the right.
 */
import { PageBar } from "@/components/km/parts";
import { SidePaneLayout } from "@/components/km/side-pane";
import { cn } from "@/lib/utils";

/** The header title and actions, then the page body in one padded column. */
export function HarborPage({
  title,
  sub,
  description,
  actions,
  fullBleed,
  sidePane,
  className,
  children,
}: {
  title: string;
  /** A short tail after the title in the header ("3 on"). */
  sub?: string;
  /** One quiet line under the header that says what the page is for. */
  description?: React.ReactNode;
  /** The page's actions, drawn on the right of the header. */
  actions?: React.ReactNode;
  /** The body is a canvas that owns the remaining height (Graph). */
  fullBleed?: boolean;
  /**
   * A row opens a pane beside the list (`side-pane.tsx`): the whole body,
   * its line included, is the list's side, so the pane stands full height
   * under the bar. Goes with `fullBleed`.
   */
  sidePane?: boolean;
  className?: string;
  children: React.ReactNode;
}): React.ReactElement {
  const body = (
    <>
      {description && (
        // Every page opens the same way as Projects, Needs you and History:
        // the bar names the page, so the h1 is for screen readers, and one
        // plain line says what the page holds. No second, bigger title.
        <header className={fullBleed ? "px-6 pt-4" : "-mt-1 px-3"}>
          <h1 className="sr-only">{title}</h1>
          <p className="max-w-[72ch] text-xs leading-5 text-text-secondary">
            {description}
          </p>
        </header>
      )}
      {children}
    </>
  );
  return (
    <>
      <PageBar title={title} sub={sub} actions={actions} />
      <div
        className={cn(
          fullBleed
            ? "flex min-h-0 w-full flex-1 flex-col"
            : "flex w-full max-w-[1440px] flex-col gap-6 px-6 pb-20 pt-5",
          className,
        )}
      >
        {sidePane ? <SidePaneLayout>{body}</SidePaneLayout> : body}
      </div>
    </>
  );
}

/** A 36px muted group header: the label, its count, and optional actions. */
export function GroupHeader({
  label,
  count,
  actions,
  className,
  as: Tag = "h2",
  id,
}: {
  label: React.ReactNode;
  count?: number;
  actions?: React.ReactNode;
  className?: string;
  as?: "h2" | "h3";
  id?: string;
}): React.ReactElement {
  return (
    <div
      className={cn(
        "flex h-9 shrink-0 items-center gap-2 rounded-lg bg-muted px-3",
        className,
      )}
    >
      {/* The count sits beside the heading, not in it, so the heading's
          name is the label alone ("Versions", not "Versions5"). */}
      <Tag
        id={id}
        className="min-w-0 truncate text-sm font-medium text-text-secondary"
      >
        {label}
      </Tag>
      {count !== undefined && (
        <span className="text-sm font-medium tabular-nums text-text-tertiary">
          {count}
        </span>
      )}
      {actions && (
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {actions}
        </div>
      )}
    </div>
  );
}

/** A group: its header, then its rows (or any body) right under it. */
export function Group({
  label,
  count,
  actions,
  id,
  className,
  children,
}: {
  label: React.ReactNode;
  count?: number;
  actions?: React.ReactNode;
  id?: string;
  className?: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <section
      id={id}
      aria-label={typeof label === "string" ? label : undefined}
      className={cn("flex flex-col gap-0.5", className)}
    >
      <GroupHeader label={label} count={count} actions={actions} />
      {children}
    </section>
  );
}

/** The class for a 36px one-line row with hover, for rows a page lays out itself. */
export const ROW_CLASS =
  "flex h-9 min-w-0 items-center gap-2.5 rounded-lg px-3 text-sm transition-colors duration-fast hover:bg-accent";

/** The class for a row's title: 13px/500, one line. */
export const ROW_TITLE_CLASS =
  "min-w-0 truncate text-sm font-medium text-text-primary";

/** The class for a row's meta on the right: 12px tertiary. */
export const ROW_META_CLASS =
  "shrink-0 text-xs tabular-nums text-text-tertiary";

/** Sentence-case 12px tertiary table heads, never uppercase or mono. */
export const TABLE_HEAD_CLASS =
  "h-8 px-3 text-left text-xs font-medium normal-case tracking-normal text-text-tertiary";
