/**
 * A filter that looks like a label with a chevron, not a form field.
 *
 * A filter that narrows the list becomes a raised chip (its own hairline on
 * the card colour); one left at its default is plain text with a chevron and
 * no box. So the toolbar draws as many boxes as there are decisions in force.
 *
 * It is still a real `<Select>`: the capsule is CSS on the trigger, so
 * typeahead, roving focus and `aria-expanded` stay Radix's. Width follows the
 * content, so a row of filters wraps later on a narrow window.
 */
import {
  Select,
  SelectContent,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";

export function FilterPill({
  value,
  onValueChange,
  /**
   * Whether this filter is currently narrowing the list.
   *
   * Not "has a value" - every filter always has one. This is *"is it away
   * from its default"*, which is the only question the raised state answers.
   * The caller owns it because only the caller knows what its default is
   * (`ALL` for kind and space, `ACTIVE` for status).
   */
  active,
  label,
  icon: Icon,
  placeholder,
  ariaLabel,
  children,
  className,
}: {
  value: string;
  onValueChange: (next: string) => void;
  active: boolean;
  /**
   * The dimension's name ("Kind", "Space", "Status").
   *
   * Given, the pill reads as the dimension at its default and as
   * `Kind · Rule` once it narrows the list, so a row of filters at rest does
   * not spell out six defaults. Omit it for a pill whose value is the label
   * (sort).
   */
  label?: string;
  /** A leading glyph, for a pill whose value alone is ambiguous (a window). */
  icon?: React.ComponentType<{ className?: string }>;
  placeholder?: string;
  ariaLabel: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Select value={value} onValueChange={onValueChange}>
      <SelectTrigger
        aria-label={ariaLabel}
        className={cn(
          "h-8 w-auto gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-sm",
          "[&>svg]:size-3.5 [&>svg]:opacity-100 [&>svg]:text-text-tertiary",
          active
            ? "border-border bg-card font-medium text-text-primary"
            : "border-transparent bg-transparent text-text-secondary hover:bg-neutral-100 hover:text-text-primary active:bg-neutral-150",
          className,
        )}
      >
        {/* `!flex`: `SelectTrigger` clamps its direct `<span>` children to one
            line with `line-clamp-1`, which is `display: -webkit-box` and would
            stack the glyph, the name and the value vertically. */}
        <span className="!flex min-w-0 items-center gap-1.5">
          {Icon && <Icon className="size-3.5 shrink-0 text-text-tertiary" />}
          {label && (
            <span className={cn(active && "font-normal text-text-tertiary")}>
              {label}
            </span>
          )}
          {/* At rest a labelled pill shows only its name. The value is still
              Radix's (`SelectValue` is what mirrors the chosen item), so it
              appears the moment the filter narrows and nothing else changes. */}
          {(!label || active) && <SelectValue placeholder={placeholder} />}
        </span>
      </SelectTrigger>
      <SelectContent>{children}</SelectContent>
    </Select>
  );
}
