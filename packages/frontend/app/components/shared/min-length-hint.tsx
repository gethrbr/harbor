/**
 * A minimum length, said under the field instead of only by a dead Save.
 *
 * The rule sits under the field while it is unmet, and the disabled Save
 * carries the same words as its `disabledReason`, so the reader is told once
 * under the field and again on the button.
 */
import { cn } from "@/lib/utils";

/** "At least 10 characters": the hint under the field. */
export function minLengthMessage(min: number): string {
  return `At least ${min} characters`;
}

/**
 * The disabled Save's reason when the form has more than one field with a
 * minimum, so the button says which one is short.
 */
export function minLengthReason(field: string, min: number): string {
  return `${field} needs at least ${min} characters`;
}

/** Trimmed, as every save trims before it checks. */
export function isUnderMinLength(value: string, min: number): boolean {
  return value.trim().length < min;
}

interface MinLengthHintProps {
  /** For the field's `aria-describedby`, set only while the hint shows. */
  id: string;
  value: string;
  min: number;
  className?: string;
}

/**
 * Shown while the field is short of `min` and gone once it is met: a standing
 * "At least 5 characters" under a 600-character rule is a line with nothing
 * left to say.
 */
export function MinLengthHint({
  id,
  value,
  min,
  className,
}: MinLengthHintProps): React.ReactElement | null {
  if (!isUnderMinLength(value, min)) return null;
  return (
    <p id={id} className={cn("text-xs text-text-tertiary", className)}>
      {minLengthMessage(min)}
    </p>
  );
}
