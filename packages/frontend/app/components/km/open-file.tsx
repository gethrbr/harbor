/**
 * "Open in Cursor" and "Show in Finder": a file on this Mac, opened in the
 * person's code editor (never the OS default, which sent a .md to Xcode), or
 * shown in its folder. The editor is chosen in Settings, "Open files in".
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderOpen } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { toastError } from "@/lib/api/error-toast";
import type { EditorChoice } from "@/lib/api/knowledge-contract";
import { showInFileManager, yourComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

import { harborBridge, OPEN_IN_APP } from "./bridge";

const EDITORS_KEY = ["desktop", "editors"] as const;

/** The editors on this Mac and the chosen one; null in a browser or an older app. */
export function useEditors(): {
  choice: EditorChoice | null;
  choose: (name: string) => void;
} {
  const client = useQueryClient();
  const bridge = harborBridge();
  const { data } = useQuery({
    queryKey: EDITORS_KEY,
    queryFn: async () => (await bridge?.editors?.()) ?? null,
    enabled: Boolean(bridge?.editors),
    staleTime: 60_000,
  });
  const set = useMutation({
    mutationFn: async (name: string) =>
      (await bridge?.setEditor?.(name)) ?? null,
    onSuccess: (choice) => {
      if (choice) client.setQueryData(EDITORS_KEY, choice);
    },
    onError: (error: unknown) => {
      toastError(
        "The editor was not changed",
        error instanceof Error ? error.message : undefined,
      );
    },
  });
  return { choice: data ?? null, choose: (name) => set.mutate(name) };
}

/** "Open in Cursor", then a quiet Finder button beside it. */
export function OpenFileButtons({
  path,
  name,
  className,
}: {
  path: string;
  /** What the file is, for the buttons' accessible names. */
  name: string;
  className?: string;
}): React.ReactElement {
  const { choice } = useEditors();
  const bridge = harborBridge();
  const open = (): void => {
    if (!bridge) {
      toastError(
        OPEN_IN_APP,
        `Opening a file on ${yourComputer()} needs the Harbor app. Open the Harbor app and try again.`,
      );
      return;
    }
    bridge.openPath(path);
  };
  const label = choice ? `Open in ${choice.chosen}` : "Open the file";
  return (
    <span className={cn("flex flex-none items-center gap-0.5", className)}>
      <Button
        variant="ghost"
        size="sm"
        onClick={open}
        title={path}
        aria-label={`${label}: ${name}`}
        className="h-7 gap-1.5 px-2"
      >
        {label}
      </Button>
      {bridge?.revealPath && (
        <TooltipProvider delayDuration={300}>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => bridge.revealPath?.(path)}
                aria-label={`${showInFileManager()}: ${name}`}
                className="size-7 text-text-tertiary"
              >
                <FolderOpen aria-hidden />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{showInFileManager()}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
    </span>
  );
}
