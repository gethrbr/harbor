import { useId } from "react";

import { Loader2 } from "lucide-react";

import { AppPageTitle } from "@/components/navigation/app-page-title";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { pageRhythm, pageWidthClass } from "@/lib/page-layout";
import { sectionTitleClass } from "@/lib/type-roles";
import { cn } from "@/lib/utils";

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
        // Left-aligned, with `AppHeaderBar`'s own gutter (`px-4 lg:px-8`), so
        // the toolbar, the `<h1>` and the body share one left edge. Width and
        // gaps come from `lib/page-layout.ts`. A top gutter, so the title
        // does not sit on the bar's edge; the bottom is generous scroll runway.
        "flex flex-col px-4 pb-10 pt-6 lg:px-8 lg:pb-12",
        pageWidthClass.form,
        pageRhythm.header,
      )}
    >
      {/* The shared title, so a settings page opens the same way every other
          page in the app does. */}
      <AppPageTitle title={title} description={description} />
      <div className={cn("flex flex-col", pageRhythm.sections)}>{children}</div>
    </div>
  );
}

export function SettingsSection({
  id,
  title,
  description,
  count,
  children,
  className,
  bare,
}: {
  /** An anchor, so a link elsewhere can land on this section (`…#id`). */
  id?: string;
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
  return (
    // `pageRhythm.section`: the rhythm's gap from the heading to the card.
    <section id={id} className={cn("flex flex-col", pageRhythm.section)}>
      {(title || description) && (
        <div className="flex flex-col gap-0.5">
          {title && (
            // The 16px section tier (`lib/type-roles.ts`): at the body's 13px
            // a page of sections reads as one flat list.
            <h2 className={cn("flex items-center gap-2", sectionTitleClass)}>
              <span>{title}</span>
              {count !== undefined && (
                <span className="text-xs tabular-nums text-text-tertiary">
                  {count}
                </span>
              )}
            </h2>
          )}
          {description && (
            <p className="text-xs text-muted-foreground">{description}</p>
          )}
        </div>
      )}
      {bare ? (
        <div className={className}>{children}</div>
      ) : (
        <div
          className={cn(
            // `rounded-2xl`, `SectionCard`'s recipe: a card owns a region and
            // is a Surface; `rounded-lg` is the Element tier its rows belong
            // to. Adjacent surfaces share a radius.
            "rounded-2xl border border-border bg-card divide-y divide-border overflow-hidden",
            className,
          )}
        >
          {children}
        </div>
      )}
    </section>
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
}) {
  const controlId = useId();
  const descriptionId = useId();
  const field: SettingsRowField = {
    id: controlId,
    "aria-describedby": description ? descriptionId : undefined,
  };
  const labelClass = "text-sm font-medium text-text-primary";

  return (
    <div
      className={cn(
        "flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 sm:gap-6 px-4 py-3 sm:px-5 sm:py-4",
        className,
      )}
    >
      <div className="flex flex-col gap-1 min-w-0">
        {typeof control === "function" ? (
          <label htmlFor={controlId} className={labelClass}>
            {label}
          </label>
        ) : (
          <div className={labelClass}>{label}</div>
        )}
        {description && (
          <div id={descriptionId} className="text-xs text-muted-foreground">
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
    </div>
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
    <div className="flex justify-end px-4 py-3 sm:px-5">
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
    <div className={cn("flex flex-col", pageRhythm.sections)} aria-hidden>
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
          <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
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
    <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:px-5 sm:py-4">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex h-5 items-center">
          <Skeleton className="h-3 w-36" />
        </div>
        <div className="flex h-[18px] items-center">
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
    <div
      className={cn("px-4 py-3 sm:px-5 sm:py-4 flex flex-col gap-4", className)}
    >
      {(title || description) && (
        <div className="flex flex-col gap-1">
          {title && (
            <div className="text-sm font-medium text-text-primary">{title}</div>
          )}
          {description && (
            <div className="text-xs text-muted-foreground">{description}</div>
          )}
        </div>
      )}
      {children}
    </div>
  );
}
