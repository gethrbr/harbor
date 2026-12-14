/**
 * The chat header's words: the project (its square and name) and the title,
 * nothing else, so the bar stays calm (founder, 12-14: "too overloaded"). The
 * branch, the worktree and Harbor's tally ("Rules sent 3 times") are in the
 * "..." menu and in the title's hover.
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
  name,
  branch,
  tally,
  project = null,
  cwd = null,
}: {
  /** A folder of the project, where its own icon is looked for. */
  cwd?: string | null;
  /** Kept for callers; the agent shows in the reply box, not here. */
  agentId?: Parameters<typeof AgentLogo>[0]["id"] | null;
  name: string;
  branch: HeaderBranch | null;
  tally: string | null;
  /** The chat's project, named first with its square so you know where you type. */
  project?: string | null;
}): React.ReactElement {
  return (
    <div className="flex h-11 min-w-0 flex-1 items-center gap-2 overflow-hidden">
      {project && (
        <span
          data-header-part="project"
          className="flex min-w-0 max-w-[12rem] flex-none items-center gap-1.5 text-xs font-medium text-text-secondary"
        >
          <ProjectMark project={project} cwd={cwd} size={16} />
          <span className="min-w-0 truncate">{project}</span>
          <span aria-hidden className="text-text-tertiary">
            /
          </span>
        </span>
      )}
      <h2
        dir="auto"
        // The branch and the tally live in the "..." menu; one hover away too.
        title={[name, branch ? `On ${branch.name}` : null, tally]
          .filter(Boolean)
          .join("\n")}
        className="min-w-0 truncate text-left text-xs font-medium text-text-primary"
      >
        {name}
      </h2>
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
