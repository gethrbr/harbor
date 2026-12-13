/**
 * The controls row under the box (agent, folder, mode, effort, worktree),
 * fitted to the room it has. Send sits to its right and is never overlapped:
 * when the row is too narrow, the controls of least value fold into one "..."
 * menu, lowest priority first, and the pinned ones (agent, folder) truncate
 * their labels last. Widths are measured as the controls are drawn and kept,
 * so a control folded away comes back when the row grows.
 */
import { useLayoutEffect, useRef, useState } from "react";

import * as PopoverPrimitive from "@radix-ui/react-popover";
import { MoreHorizontal } from "lucide-react";

import { COMPOSER_CONTROL } from "@/components/km/threads/composer";
import { PopoverSurface } from "@/components/km/threads/composer-motion";
import { cn } from "@/lib/utils";

/** One control in the row. */
export interface ToolbarItem {
  readonly key: string;
  readonly node: React.ReactNode;
  /** Higher stays longer; the lowest folds into "..." first. */
  readonly priority: number;
  /** Never folded: the label truncates instead (agent, folder). */
  readonly pinned?: boolean;
}

/** The "..." button's width and the gap between controls, in pixels. */
const MORE_WIDTH = 28;
const GAP = 1;
/** A control not measured yet is taken to be this wide. */
const GUESS = 110;

/**
 * The keys to fold away so the rest fit in `room`: lowest priority first,
 * pinned ones never, nor one that draws nothing (folding it frees no room).
 * Pure, so it is tested without a layout.
 */
export function foldedKeys(
  items: readonly ToolbarItem[],
  widths: ReadonlyMap<string, number>,
  room: number,
): Set<string> {
  const width = (item: ToolbarItem): number => widths.get(item.key) ?? GUESS;
  const total = (shown: readonly ToolbarItem[]): number =>
    shown.reduce((sum, item) => sum + width(item), 0) +
    Math.max(0, shown.length - 1) * GAP;
  const folded = new Set<string>();
  if (total(items) <= room) return folded;
  // Out of room: the "..." button takes its share, then the rest are kept
  // highest priority first, each one that still fits (a narrow one may fit
  // where a wider, higher one did not).
  const foldable = items
    .filter((item) => !item.pinned && width(item) > 0)
    .sort((a, b) => b.priority - a.priority);
  for (const item of foldable) folded.add(item.key);
  const fits = (): boolean =>
    total(items.filter((one) => !folded.has(one.key))) + GAP + MORE_WIDTH <=
    room;
  for (const item of foldable) {
    folded.delete(item.key);
    if (!fits()) folded.add(item.key);
  }
  return folded;
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((key) => b.has(key));

export function ComposerToolbar({
  items,
}: {
  items: readonly ToolbarItem[];
}): React.ReactElement {
  const row = useRef<HTMLDivElement>(null);
  const widths = useRef(new Map<string, number>());
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const [room, setRoom] = useState(0);
  const [moreOpen, setMoreOpen] = useState(false);

  // Measure what is drawn, then fold what does not fit, before paint.
  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    for (const child of el.querySelectorAll<HTMLElement>("[data-tool]")) {
      const key = child.dataset.tool;
      // A squeezed control is narrower than it wants: keep its own width.
      if (key && child.dataset.squeezed !== "true") {
        widths.current.set(key, child.scrollWidth);
      }
    }
    const next = foldedKeys(items, widths.current, el.clientWidth);
    if (!sameSet(next, folded)) setFolded(next);
  }, [items, folded, room]);

  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    const watch = new ResizeObserver(() => setRoom(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const shown = items.filter((item) => !folded.has(item.key));
  const hidden = items.filter((item) => folded.has(item.key));
  // Only once everything that can fold has, the pinned controls give way.
  const squeezed = shown.every((item) => item.pinned) && hidden.length > 0;
  return (
    <div
      ref={row}
      data-room={room}
      className="flex min-w-0 flex-1 items-center gap-px overflow-hidden"
    >
      {shown.map((item) => (
        <div
          key={item.key}
          data-tool={item.key}
          data-squeezed={squeezed ? "true" : undefined}
          className={cn(
            "flex min-w-0 items-center",
            squeezed
              ? // Pinned and out of room: it shrinks, its own label truncating.
                "flex-[0_1_auto] [&>*]:max-w-full [&>*]:flex-[0_1_auto]"
              : "flex-none",
          )}
        >
          {item.node}
        </div>
      ))}
      {hidden.length > 0 && (
        <PopoverPrimitive.Root open={moreOpen} onOpenChange={setMoreOpen}>
          <PopoverPrimitive.Trigger
            aria-label={`More options: ${hidden.length}`}
            title="More options"
            // What it holds, so "/effort" can open it (composer.tsx runHere).
            data-toolbar-more={hidden.map((item) => item.key).join(" ")}
            className={cn(COMPOSER_CONTROL, "flex-none px-1.5")}
          >
            <MoreHorizontal aria-hidden />
          </PopoverPrimitive.Trigger>
          <PopoverSurface
            open={moreOpen}
            side="bottom"
            data-toolbar-folded=""
            className="flex min-w-[12rem] flex-col items-stretch gap-0.5 p-1.5 [&>*]:justify-start"
          >
            {hidden.map((item) => (
              <div key={item.key} className="flex [&>*]:w-full">
                {item.node}
              </div>
            ))}
          </PopoverSurface>
        </PopoverPrimitive.Root>
      )}
    </div>
  );
}
