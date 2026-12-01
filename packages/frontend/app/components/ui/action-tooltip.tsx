import { Kbd } from "./kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

/**
 * The keyboard key that drives an action, rendered inside its tooltip. The
 * tooltip is already the box, so the key is type only (`<Kbd variant="bare">`).
 */
export function ShortcutHint({ children }: { children: React.ReactNode }) {
  return <Kbd variant="bare">{children}</Kbd>;
}

/**
 * An icon button in a row gutter says what it does, and which key does it.
 * It makes hiding a row's actions (revealed on hover and `focus-within`)
 * workable: an unlabelled icon is a guess, and an unannounced shortcut goes
 * unused.
 *
 * Needs a `<TooltipProvider>` above it. Each surface supplies its own, so wrap
 * the list, not the button.
 */
export function ActionTooltip({
  label,
  shortcut,
  children,
}: {
  label: string;
  shortcut?: string;
  children: React.ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="top" sideOffset={6} className="text-xs">
        <span className="flex items-center gap-2">
          {label}
          {shortcut && <ShortcutHint>{shortcut}</ShortcutHint>}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
