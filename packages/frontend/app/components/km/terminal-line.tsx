/**
 * The app is a view of the CLI (RELEASE_SCOPE_PLAN): a screen that does
 * something says, in one quiet line, the `harbor` command that does the same
 * from the terminal, with a button that copies it.
 */
import { useState } from "react";

import { Check, Copy } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/copy-text";
import { cn } from "@/lib/utils";

/** A word the shell reads as itself, never as syntax. */
const PLAIN_WORD = /^[A-Za-z0-9._@/-]+$/;

/**
 * One word, safe to paste into a terminal. A name read from disk (a skill's
 * folder or frontmatter, a plugin, an id) could hold `; rm -rf ~` or `$(x)`:
 * anything outside plain letters, digits and `._@/-` is wrapped in single
 * quotes, with each `'` written as `'\''`, so the shell runs nothing in it.
 */
export function shellQuote(word: string): string {
  if (PLAIN_WORD.test(word)) return word;
  return `'${word.replace(/'/g, "'\\''")}'`;
}

/** A `harbor` command line from its words, each dynamic word quoted. */
export function harborCommand(...words: readonly string[]): string {
  return ["harbor", ...words.map(shellQuote)].join(" ");
}

/** `harbor needs skip <id>`: the pane's Skip from the terminal. */
export function needsSkipCommand(findingId: string): string {
  return harborCommand("needs", "skip", findingId.slice(-6));
}

/**
 * `harbor needs fix <id> <choice>`: the CLI takes a card by the last six
 * characters of its id (`shortId` in the CLI) and a choice by its id.
 */
export function needsFixCommand(findingId: string, optionId: string): string {
  return harborCommand("needs", "fix", findingId.slice(-6), optionId);
}

/**
 * `harbor instructions give <id> to <agent>` (`memory give` for a note): the
 * rule pane's Give from the terminal. The CLI takes a rule by the last six
 * characters of its id, the same `#id` the pane's head shows.
 */
export function giveCommand(
  note: boolean,
  itemId: string,
  agent: string,
): string {
  return harborCommand(
    note ? "memory" : "instructions",
    "give",
    itemId.slice(-6),
    "to",
    agent,
  );
}

/** `harbor skills off <name>` (or `on`), the skill's switch from the terminal. */
export function skillSwitchCommand(on: boolean, name: string): string {
  return harborCommand("skills", on ? "off" : "on", name);
}

export function TerminalLine({
  command,
  className,
  stacked = false,
  lead = "Also from the terminal:",
}: {
  command: string;
  className?: string;
  /** In a narrow pane: the label on its own line, so the command fits whole. */
  stacked?: boolean;
  /** The words before the command: "Run" when the command is the fix itself. */
  lead?: string;
}): React.ReactElement {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await copyText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Couldn't copy the command. Select it and copy it by hand.");
    }
  };
  return (
    <p
      className={cn(
        "flex min-w-0 items-center gap-x-2 text-xs text-text-tertiary",
        stacked && "flex-wrap",
        className,
      )}
    >
      <span className={cn("flex-none", stacked && "w-full")}>{lead}</span>
      <code
        className={cn(
          "min-w-0 font-mono text-text-secondary",
          // 11px fits "harbor instructions give <id> to copilot" (42
          // characters) on one line beside the copy button in a 360px pane;
          // at 12px "codex" fell onto a line of its own.
          stacked ? "flex-1 break-words text-[11px]" : "truncate",
        )}
      >
        {command}
      </code>
      <Button
        variant="ghost"
        size="icon"
        className="size-6 flex-none"
        aria-label={copied ? "Copied" : `Copy ${command}`}
        onClick={() => void copy()}
      >
        {copied ? (
          <Check aria-hidden className="size-3.5" />
        ) : (
          <Copy aria-hidden className="size-3.5" />
        )}
      </Button>
    </p>
  );
}
