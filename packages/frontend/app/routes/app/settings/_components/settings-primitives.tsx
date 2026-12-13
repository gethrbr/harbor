import { useId } from "react";

import { Loader2 } from "lucide-react";

import { SKELETON_DELAY } from "@/components/km/list-skeleton";
import { TerminalLine } from "@/components/km/terminal-line";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { pageRhythm, pageWidthClass } from "@/lib/page-layout";
import { cn } from "@/lib/utils";

/** A settings card: 8px corners, one hairline edge, hairlines between rows. */
const SETTINGS_CARD =
  "overflow-hidden rounded-lg border border-border bg-card divide-y divide-border";

export function SettingsPage({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        // Opens as every page does since the Threads pass: the bar names the
        // section ("Settings > Chats"), so the h1 is for screen readers, and
        // one quiet 13px line says what the section holds. 24px from the
        // panel's edge, the bar's own gutter; the bottom is scroll runway.
        "flex flex-col px-6 pb-12 pt-4",
        pageWidthClass.form,
        pageRhythm.header,
      )}
    >
      <header>
        <h1 tabIndex={-1} className="sr-only">
          {title}
        </h1>
        {description && (
          <p className="max-w-[80ch] text-xs leading-5 text-text-secondary">
            {description}
          </p>
        )}
      </header>
      <div className={cn("flex flex-col", pageRhythm.sections)}>{children}</div>
    </div>
  );
}

export function SettingsSection({
  id,
  label,
  title,
  description,
  count,
  footnote,
  children,
  className,
  bare,
}: {
  /** An anchor, so a link elsewhere can land on this section (`…#id`). */
  id?: string;
  /** The section's name for screen readers, when it draws no title. */
  label?: string;
  /** One quiet line under the card: where else this can be changed. */
  footnote?: React.ReactNode;
  title?: string;
  description?: string;
  /**
   * Optional trailing count beside the heading. Pass the number, not a
   * string baked into the title; it is drawn as the tertiary tabular span the
   * rest of the app uses. Omit it rather than passing 0.
   */
  count?: number;
  children: React.ReactNode;
  className?: string;
  /** render children without the card border (for tables / custom blocks) */
  bare?: boolean;
}) {
  const body = bare ? (
    <div className={className}>{children}</div>
  ) : (
    // One 8px card per section, hairlines between its rows.
    <div className={cn(SETTINGS_CARD, className)}>{children}</div>
  );
  return (
    // `pageRhythm.section`: the rhythm's gap from the heading to the card.
    <section
      id={id}
      aria-label={label}
      className={cn("flex flex-col", pageRhythm.section)}
    >
      {(title || description) && (
        <div className="flex flex-col gap-0.5">
          {title && (
            // 14/20 semibold, the section head of Home and the Threads side
            // panel: a step over the 13px rows, not a second page title.
            <h2 className="flex items-center gap-2 text-sm font-semibold leading-5 text-text-primary">
              <span>{title}</span>
              {count !== undefined && (
                <span className="text-xs tabular-nums text-text-tertiary">
                  {count}
                </span>
              )}
            </h2>
          )}
          {description && (
            <p className="text-xs leading-5 text-text-tertiary">
              {description}
            </p>
          )}
        </div>
      )}
      {footnote ? (
        // The note belongs to the card, so it sits 8px under it, not a
        // section's 16px away.
        <div className="flex flex-col gap-2">
          {body}
          <p className="text-xs leading-5 text-text-tertiary">{footnote}</p>
        </div>
      ) : (
        body
      )}
    </section>
  );
}

/** A command or a path inside settings words: `harbor doctor`. */
export function SettingsCode({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <code className="rounded-sm bg-muted px-1 font-mono text-2xs text-text-secondary">
      {children}
    </code>
  );
}

/**
 * A card's one quiet line when it has no rows to show: reading, empty, an
 * error, or why it cannot work here. Padded as a row, so the card keeps its
 * shape.
 */
export function SettingsMessage({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <p className="px-4 py-3 text-xs leading-5 text-text-tertiary">{children}</p>
  );
}

/** A card's last row: the `harbor` command that does the same from a terminal. */
export function SettingsCommandRow({
  command,
}: {
  command: string;
}): React.ReactElement {
  return (
    <div className="px-4 py-3">
      <TerminalLine command={command} />
    </div>
  );
}

/** What a {@link SettingsRow} hands a control it names: spread it on the control. */
export interface SettingsRowField {
  id: string;
  "aria-describedby": string | undefined;
}

export function SettingsRow({
  label,
  description,
  control,
  children,
  className,
  as: Row = "div",
}: {
  label: React.ReactNode;
  description?: React.ReactNode;
  /**
   * A node, or a function of the ids that tie the row's words to one field.
   *
   * Pass a function for a switch, a select or an input, and the label becomes
   * a real `<label htmlFor>` (the field's name, and a click on it reaches the
   * field) and the description its `aria-describedby`. A node stays untied,
   * which is right for a button: a `<label>` would rename "Change email" to
   * "Email".
   */
  control?: React.ReactNode | ((field: SettingsRowField) => React.ReactNode);
  children?: React.ReactNode;
  className?: string;
  /** `li` for a row of a list (`<ul>` of agents, of hidden projects). */
  as?: "div" | "li";
}) {
  const controlId = useId();
  const descriptionId = useId();
  const field: SettingsRowField = {
    id: controlId,
    "aria-describedby": description ? descriptionId : undefined,
  };
  // 13/20 medium over a 13/20 tertiary line: the Threads row's two levels.
  const labelClass = "text-xs font-medium leading-5 text-text-primary";

  return (
    <Row
      className={cn(
        // 44px for one line, the list row's height; 56px with a description.
        "flex flex-col justify-center gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6",
        description ? "min-h-14" : "min-h-11",
        className,
      )}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        {typeof control === "function" ? (
          <label htmlFor={controlId} className={labelClass}>
            {label}
          </label>
        ) : (
          <div className={labelClass}>{label}</div>
        )}
        {description && (
          <div
            id={descriptionId}
            className="text-xs leading-5 text-text-tertiary"
          >
            {description}
          </div>
        )}
      </div>
      {control && (
        <div className="flex-shrink-0 self-start sm:self-auto">
          {typeof control === "function" ? control(field) : control}
        </div>
      )}
      {children}
    </Row>
  );
}

/**
 * The one Save a card's text fields share, as the card's last row.
 *
 * The settings save contract: a switch, or a select with one answer, saves
 * the moment it changes and says so in a toast. A half-typed value is not a
 * decision, so the text fields in a card are committed by this one button,
 * bottom right of the card, disabled until something changed. One per card,
 * never in the page header.
 *
 * `type="submit"` when the card is a `<form>`, so Enter in a field saves too.
 */
export function SettingsSaveRow({
  dirty,
  pending,
  onSave,
  type = "button",
}: {
  dirty: boolean;
  pending: boolean;
  onSave?: () => void;
  type?: "button" | "submit";
}): React.ReactElement {
  return (
    <div className="flex justify-end px-4 py-3">
      {/* Primary: each page carries one of these, and it is what the page is for. */}
      <Button
        type={type}
        variant="default"
        size="sm"
        disabled={!dirty || pending}
        onClick={onSave}
      >
        {pending && <Loader2 className="animate-spin" />}
        Save
      </Button>
    </div>
  );
}

/** One section of a {@link SettingsSkeleton}. */
export interface SettingsSkeletonSection {
  /** Draw the heading a titled `SettingsSection` carries above its card. */
  titled?: boolean;
  /** How many `SettingsRow`-tall rows the card holds. */
  rows: number;
}

/**
 * The loading state a settings tab shows before its data lands.
 *
 * Each section is a card holding `SettingsRow`-shaped rows at their padding
 * and line heights, and the caller says how many, so the real sections land in
 * the shape that held their place.
 */
export function SettingsSkeleton({
  sections,
}: {
  sections: readonly SettingsSkeletonSection[];
}) {
  return (
    // The gaps `SettingsPage` and `SettingsSection` lay real sections out on
    // (`lib/page-layout.ts`), so the cards do not jump when the real ones land.
    // Drawn only once the read has taken 150ms, so a fast one never flashes.
    <div
      className={cn("flex flex-col", pageRhythm.sections, SKELETON_DELAY)}
      aria-hidden
    >
      {sections.map((section, index) => (
        <section
          key={index}
          className={cn("flex flex-col", pageRhythm.section)}
        >
          {section.titled && (
            <div className="flex h-5 items-center">
              <Skeleton className="h-3 w-28" />
            </div>
          )}
          <div className={SETTINGS_CARD}>
            {Array.from({ length: section.rows }, (_, row) => (
              <SkeletonRow key={row} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

/**
 * One `SettingsRow`: the same padding and stacking, with each bar centred in
 * the line box of the text it stands for (a 13px label, a 12px description)
 * so the row is as tall as the real one.
 */
function SkeletonRow() {
  return (
    <div className="flex min-h-14 flex-col justify-center gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex h-5 items-center">
          <Skeleton className="h-3 w-36" />
        </div>
        <div className="flex h-5 items-center">
          <Skeleton className="h-2.5 w-56 max-w-full" />
        </div>
      </div>
      <Skeleton className="h-8 w-20 shrink-0 self-start sm:self-auto" />
    </div>
  );
}

export function SettingsBlock({
  title,
  description,
  children,
  className,
}: {
  title?: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col gap-4 px-4 py-3", className)}>
      {(title || description) && (
        <div className="flex flex-col gap-1">
          {title && (
            <div className="text-xs font-medium leading-5 text-text-primary">
              {title}
            </div>
          )}
          {description && (
            <div className="text-xs leading-5 text-text-tertiary">
              {description}
            </div>
          )}
        </div>
      )}
      {children}
    </div>
  );
}
