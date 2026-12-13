/**
 * The chat header's "Memory" button: opens the Memory view
 * (`memory-view.tsx`) in a sheet at the right. The view and its writes load
 * only when it opens, so the chat itself carries none of it.
 */
import { lazy, Suspense, useEffect, useState } from "react";

import { Sheet, SheetContent } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

import type { AgentThread } from "./model";
import { PANEL_ACTION, PanelSkeleton } from "./panel-frame";

const MemoryView = lazy(() =>
  import("./memory-view").then((module) => ({ default: module.MemoryView })),
);

/** The event that opens a chat's Memory view, on one rule or all. */
const OPEN_MEMORY = "harbor:open-memory";

interface OpenMemoryDetail {
  threadId: string;
  conventionId: string | null;
}

/** Open the chat's Memory view from elsewhere in the chat (the memory rail), on one rule. */
export function openMemory(
  threadId: string,
  conventionId: string | null,
): void {
  window.dispatchEvent(
    new CustomEvent<OpenMemoryDetail>(OPEN_MEMORY, {
      detail: { threadId, conventionId },
    }),
  );
}

/** The header-less form: the sheet alone, opened by `openMemory` (the memory rail mounts it). */
export function MemorySheet({
  thread,
}: {
  thread: AgentThread;
}): React.ReactElement {
  return <ChatMemoryButton thread={thread} trigger={false} />;
}

export function ChatMemoryButton({
  thread,
  className,
  trigger = true,
}: {
  thread: AgentThread;
  className?: string;
  /** Draw the "Memory" button; false leaves only the sheet, for `openMemory`. */
  trigger?: boolean;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [focus, setFocus] = useState<string | null>(null);
  useEffect(() => {
    const onOpen = (event: Event): void => {
      const detail = (event as CustomEvent<OpenMemoryDetail>).detail;
      if (detail?.threadId !== thread.id) return;
      setFocus(detail.conventionId);
      setOpen(true);
    };
    window.addEventListener(OPEN_MEMORY, onOpen);
    return () => window.removeEventListener(OPEN_MEMORY, onOpen);
  }, [thread.id]);
  return (
    <>
      {trigger && (
        <button
          type="button"
          onClick={() => {
            setFocus(null);
            setOpen(true);
          }}
          title="Every rule this project's agents get"
          className={cn(PANEL_ACTION, "flex-none", className)}
        >
          Memory
        </button>
      )}{" "}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="right"
          className="flex w-[min(40rem,92vw)] max-w-none flex-col gap-0 border-l border-border bg-background p-0 shadow-none sm:max-w-none"
        >
          {open && (
            <Suspense fallback={<PanelSkeleton label="Reading your rules" />}>
              <MemoryView key={focus ?? "all"} thread={thread} focus={focus} />
            </Suspense>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
