import { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from "react";

import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

// A field that grows with its text. It is its own module, not part of
// `context-primitives`: that file is the page shell, so tests that render a
// context page stub it wholesale and would stub this control away too.
/** Tallest an editor field grows before it starts scrolling itself. */
const MAX_EDIT_HEIGHT_PX = 320;

/**
 * A field that is as tall as its text, up to a ceiling. A fixed `rows` box
 * pads a one-line value and scrolls a long one; sizing to content avoids both.
 */
export function AutoGrowTextarea({
  value,
  onValueChange,
  className,
  ...rest
}: Omit<ComponentPropsWithoutRef<"textarea">, "onChange" | "value"> & {
  value: string;
  onValueChange: (next: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_EDIT_HEIGHT_PX)}px`;
  }, [value]);

  return (
    <Textarea
      ref={ref}
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
      // `resize-none` because the height is the content's to decide, and
      // `text-sm` because this is the claim being judged - it was `text-xs`,
      // which made the one thing on the row that has to be read carefully the
      // smallest text on it.
      className={cn(
        "min-h-0 resize-none overflow-y-auto text-sm leading-relaxed",
        className,
      )}
      {...rest}
    />
  );
}
