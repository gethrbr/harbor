/**
 * The chat header's words: the title, the branch and Harbor's tally ("Rules
 * sent 3 times"), and the "..." menu that always holds the branch and the
 * tally in full.
 *
 * Only the title truncates. The row wraps, and its second line is clipped,
 * so a part with no room drops out whole instead of shrinking to a stub:
 * - the title asks for 55% of the words row (about 40% of the header with
 *   its buttons) and grows to its full length;
 * - the branch asks for 8 characters and an ellipsis and grows to its name,
 *   and below that it drops out;
 * - the tally shows whole or not at all, and it drops out first.
 * Whatever drops out is still in the "..." menu.
 */
import { useEffect, useState } from "react";

import { Check, Copy, GitBranch, MoreHorizontal } from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { KM_FOCUS } from "@/components/km/parts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { copyText } from "@/lib/copy-text";
import { cn } from "@/lib/utils";

import { ProjectMark } from "./project-mark";

/** Each part sits on a full 44px line, so a part that wraps is out of view. */
const LINE = "flex h-11 items-center";

export interface HeaderBranch {
  name: string;
  /** Hover words: the branch, and the worktree's folder when it has one. */
  title: string;
  worktree: boolean;
  /** The mark's word: "worktree" unless said ("clone": a second checkout the agent moved to). */
  mark?: "worktree" | "clone";
  /** Where the chat works and where it started, for the "..." menu, when the agent moved its work. */
  lines?: readonly string[];
}

export function ChatHeaderMeta({
  agentId,
  name,
  branch,
  tally,
  project = null,
}: {
  agentId: Parameters<typeof AgentLogo>[0]["id"] | null;
  /** The chat's project, named first with its square so you know where you type. */
  project?: string | null;
  name: string;
  branch: HeaderBranch | null;
  tally: string | null;
}): React.ReactElement {
  return (
    <div className="flex h-11 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden">
      {project && (
        <span
          data-header-part="project"
          className={cn(
            LINE,
            "min-w-0 max-w-[12rem] flex-none gap-1.5 text-xs font-medium text-text-secondary",
          )}
        >
          <ProjectMark project={project} size={14} />
          <span className="min-w-0 truncate">{project}</span>
          <span aria-hidden className="text-text-tertiary">
            /
          </span>
        </span>
      )}
      {agentId && (
        <span className={cn(LINE, "flex-none")}>
          <AgentLogo id={agentId} size={14} />
        </span>
      )}
      <h2
        dir="auto"
        // Whatever the row has no room for is still one hover away.
        title={[name, branch ? `On ${branch.name}` : null, tally]
          .filter(Boolean)
          .join("\n")}
        className={cn(
          LINE,
          "min-w-0 max-w-max grow-[3] basis-[55%] text-left text-xs font-medium text-text-primary",
        )}
      >
        <span className="min-w-0 truncate">{name}</span>
      </h2>
      {branch && (
        <span
          title={branch.title}
          data-header-part="branch"
          className={cn(
            LINE,
            "min-w-0 max-w-max grow basis-[calc(8ch+1.75rem)] gap-1 text-2xs text-text-tertiary",
          )}
        >
          <GitBranch aria-hidden className="size-3 flex-none" />
          <span className="min-w-0 max-w-[16rem] truncate font-mono">
            {branch.name}
          </span>
          {branch.worktree && (
            <span className="flex-none rounded-sm bg-text-primary/[0.06] px-1 leading-4">
              {branch.mark ?? "worktree"}
            </span>
          )}
        </span>
      )}
      {tally && (
        <span
          data-header-part="tally"
          className={cn(
            LINE,
            "ml-auto flex-none whitespace-nowrap text-2xs text-text-tertiary",
          )}
        >
          {tally}
        </span>
      )}
    </div>
  );
}

/** The "..." menu: the branch (with a copy) and the tally, always whole. */
export function ChatHeaderMore({
  branch,
  tally,
}: {
  branch: HeaderBranch | null;
  tally: string | null;
}): React.ReactElement | null {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  if (!branch && !tally) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label="More about this chat"
        title="More about this chat"
        className={cn(
          "grid size-6 flex-none place-items-center rounded-md text-text-tertiary transition-colors hover:bg-accent hover:text-text-primary data-[state=open]:bg-accent data-[state=open]:text-text-primary [&_svg]:size-3.5",
          KM_FOCUS,
        )}
      >
        <MoreHorizontal aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {tally && (
          <DropdownMenuLabel className="text-xs font-normal text-text-secondary">
            {tally}
          </DropdownMenuLabel>
        )}
        {tally && branch && <DropdownMenuSeparator />}
        {branch && (
          <>
            <DropdownMenuLabel className="flex items-center gap-1.5 text-xs font-normal text-text-secondary">
              <GitBranch aria-hidden className="size-3 flex-none" />
              <span className="min-w-0 break-all font-mono">{branch.name}</span>
            </DropdownMenuLabel>
            {branch.lines
              ? branch.lines.map((line) => (
                  <DropdownMenuLabel
                    key={line}
                    className="pt-0 text-2xs font-normal text-text-tertiary"
                  >
                    {line}
                  </DropdownMenuLabel>
                ))
              : branch.worktree && (
                  <DropdownMenuLabel className="pt-0 text-2xs font-normal text-text-tertiary">
                    In a worktree of its own
                  </DropdownMenuLabel>
                )}
            <DropdownMenuItem
              onSelect={(event) => {
                event.preventDefault();
                void copyText(branch.name).then(
                  () => setCopied(true),
                  () => setCopied(false),
                );
              }}
            >
              {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
              {copied ? "Copied" : "Copy branch name"}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
