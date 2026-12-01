import { useCallback, useState } from "react";

import { Check, ClipboardCopy } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";

/**
 * Copy `text`, and say so for two seconds. Shared by the command box and the
 * agent button.
 */
export function useCopy(text: string): [boolean, () => void] {
  const [copied, setCopied] = useState(false);

  const copy = useCallback(() => {
    navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      },
      () => {
        // Clipboard denied (insecure origin, or the user said no). The command
        // is on screen to select, but the agent's instructions are not, so a
        // silent failure would leave a press that did nothing.
        toast.error("Couldn't copy: your browser blocked the clipboard.");
      },
    );
  }, [text]);

  return [copied, copy];
}

/** Displays a command or address and copies it on request. */
export function CopyableCommand({
  command,
  copyLabel = "Copy command",
}: {
  command: string;
  copyLabel?: string;
}) {
  const [copied, copy] = useCopy(command);

  return (
    <div className="mt-3 flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
      <code className="min-w-0 flex-1 truncate font-mono text-sm text-foreground">
        {command}
      </code>
      <Button
        size="sm"
        variant="ghost"
        className="flex-shrink-0"
        onClick={copy}
        aria-label={copyLabel}
      >
        {copied ? (
          <>
            <Check className="size-3.5" />
            Copied
          </>
        ) : (
          <>
            <ClipboardCopy className="size-3.5" />
            Copy
          </>
        )}
      </Button>
    </div>
  );
}
