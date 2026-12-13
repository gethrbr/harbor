/**
 * ⌘K: find a rule or an agent chat, start a chat, or jump to a screen.
 *
 * Search is over the rules' own words, on this Mac. Answers written by a
 * language model wait for the thinker (a later release), so nothing here pretends
 * to answer a question.
 */
import { useMemo, useRef, useState } from "react";

import { ArrowRight, BookOpen } from "lucide-react";
import { useNavigate } from "react-router";

import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

import { useKnowledgeItems } from "./api";
import { kindOf } from "./manager";
import { isSolo, reachOf, soloName } from "./model";
import {
  PaletteChatActions,
  PaletteChats,
  paletteFilter,
  useChatThreads,
} from "./palette-chats";
import { PaletteThreadActions } from "./palette-thread-actions";
import { ReachPill } from "./parts";
import { KM_NAMES, KM_PATHS } from "./paths";
import { useFoundAgents } from "./summary";

/**
 * Linear's palette proportions: 640px wide, 12px radius, a 0.5px edge, a 44px
 * field, 36px rows and quiet 12px group labels. Set here rather than on the
 * shared `CommandDialog`, which other dialogs still use at their own size.
 */
const PALETTE_CLASS =
  "max-w-[640px] gap-0 overflow-hidden rounded-3xl border-[0.5px] border-edge bg-popover p-0 shadow-float sm:rounded-3xl";
const COMMAND_CLASS = [
  "rounded-none bg-transparent",
  "[&_[cmdk-input-wrapper]]:h-11 [&_[cmdk-input-wrapper]]:border-b-[0.5px] [&_[cmdk-input-wrapper]]:px-4",
  "[&_[cmdk-input-wrapper]_svg]:size-4 [&_[cmdk-input-wrapper]_svg]:text-text-tertiary [&_[cmdk-input-wrapper]_svg]:opacity-100",
  "[&_[cmdk-group]]:px-2 [&_[cmdk-group]]:py-1",
  "[&_[cmdk-group-heading]]:flex [&_[cmdk-group-heading]]:h-8 [&_[cmdk-group-heading]]:items-center [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-0 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-text-tertiary",
  "[&_[cmdk-item]]:h-9 [&_[cmdk-item]]:gap-3 [&_[cmdk-item]]:rounded-2xl [&_[cmdk-item]]:px-2 [&_[cmdk-item]]:py-0 [&_[cmdk-item]]:text-sm [&_[cmdk-item]]:font-medium [&_[cmdk-item]]:text-text-secondary",
  "[&_[cmdk-item][data-selected=true]]:text-text-primary [&_[cmdk-item]_svg]:size-4",
].join(" ");

const JUMPS: { label: string; to: string }[] = [
  { label: KM_NAMES.overview, to: KM_PATHS.overview },
  { label: KM_NAMES.graph, to: KM_PATHS.graph },
  { label: "Everything your agents know", to: KM_PATHS.instructions },
  { label: KM_NAMES.history, to: KM_PATHS.history },
];

export function CommandPalette({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): React.ReactElement {
  const navigate = useNavigate();
  const items = useKnowledgeItems();
  const [query, setQuery] = useState("");
  const { agents: found } = useFoundAgents();
  const solo = isSolo(found);
  const threads = useChatThreads(open);
  // The clock is read once per opening, so "4m" holds still while you type.
  const [clock, setClock] = useState(() => ({ open, now: new Date() }));
  if (clock.open !== open) setClock({ open, now: new Date() });
  const { now } = clock;
  const filter = useMemo(() => paletteFilter(threads, now), [threads, now]);

  const go = (to: string): void => {
    onOpenChange(false);
    setQuery("");
    void navigate(to);
  };
  // An action on the open chat runs once the palette has closed, and the
  // cursor is not handed back to where it was: a field the action opens
  // (rename) keeps it.
  const keepFocus = useRef(false);
  const run = (action: () => void): void => {
    keepFocus.current = true;
    onOpenChange(false);
    setQuery("");
    window.setTimeout(action, 0);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={cn(PALETTE_CLASS, "[&>button:last-child]:hidden")}
        onCloseAutoFocus={(event) => {
          if (!keepFocus.current) return;
          keepFocus.current = false;
          event.preventDefault();
        }}
      >
        <Command className={COMMAND_CLASS} filter={filter}>
          <DialogTitle className="sr-only">Ask or jump to</DialogTitle>
          <DialogDescription className="sr-only">
            Search what your agents know and your agent chats, or go to a
            screen.
          </DialogDescription>
          <CommandInput
            value={query}
            onValueChange={setQuery}
            placeholder={
              (solo
                ? `Search what ${soloName(found)} knows`
                : "Search what your agents know") +
              (threads.length > 0 ? ", or a chat" : "")
            }
            className="h-11 text-sm placeholder:text-text-tertiary max-sm:text-base"
          />
          <CommandList className="max-h-[400px] py-1">
            <CommandEmpty>Nothing matches. Try other words.</CommandEmpty>
            <PaletteThreadActions onRun={run} />
            <PaletteChats query={query} threads={threads} now={now} onGo={go} />
            <PaletteChatActions onGo={go} />
            {(items.data?.length ?? 0) > 0 && (
              <CommandGroup heading="What it knows">
                {(items.data ?? []).map((item) => {
                  const reach = reachOf(item.loadedBy, found);
                  return (
                    <CommandItem
                      key={item.id}
                      value={`${item.text} ${item.id}`}
                      onSelect={() =>
                        go(
                          `${kindOf(item.source.kind) === "notes" ? KM_PATHS.memory : KM_PATHS.instructions}?item=${encodeURIComponent(item.id)}`,
                        )
                      }
                    >
                      <BookOpen className="text-text-tertiary" />
                      <span className="min-w-0 flex-1 truncate">
                        {item.text}
                      </span>
                      {!solo && (
                        <ReachPill shape={reach.shape} label={reach.label} />
                      )}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            )}
            <CommandGroup heading="Go to">
              {JUMPS.map((jump) => (
                <CommandItem
                  key={jump.to}
                  value={jump.label}
                  onSelect={() => go(jump.to)}
                >
                  <ArrowRight className="text-text-tertiary" />
                  {jump.label}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
