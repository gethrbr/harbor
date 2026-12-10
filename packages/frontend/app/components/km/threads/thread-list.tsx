/**
 * The left column of Threads: search, the project and agent filters, and the
 * threads grouped by day, newest first. One row, one line.
 */
import { useMemo } from "react";

import { Search, X } from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { chipClass } from "@/components/km/filter-bar";
import { dayLabel } from "@/components/km/model";
import { KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

import {
  agentIdOf,
  agentName,
  agoLabel,
  type AgentThread,
  type ThreadFilter,
  threadTitle,
} from "./model";

interface DayGroup {
  readonly label: string;
  readonly threads: readonly AgentThread[];
}

function byDay(threads: readonly AgentThread[], now: Date): DayGroup[] {
  const groups: { label: string; threads: AgentThread[] }[] = [];
  for (const thread of threads) {
    const label = dayLabel(thread.at, now);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.threads.push(thread);
    else groups.push({ label, threads: [thread] });
  }
  return groups;
}

/** One filter as a chip that opens its choices: "Project", or the one picked. */
function FilterChip({
  label,
  all,
  value,
  options,
  nameOf,
  onChange,
}: {
  label: string;
  all: string;
  value: string | null;
  options: readonly string[];
  nameOf: (option: string) => string;
  onChange: (value: string | null) => void;
}): React.ReactElement {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          className={cn(chipClass(value !== null), "max-w-[140px]", KM_FOCUS)}
        >
          <span className="truncate">{value ? nameOf(value) : label}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[180px]">
        <DropdownMenuRadioGroup
          value={value ?? ""}
          onValueChange={(next) => onChange(next === "" ? null : next)}
        >
          <DropdownMenuRadioItem value="">{all}</DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          {options.map((option) => (
            <DropdownMenuRadioItem key={option} value={option}>
              {nameOf(option)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ThreadList({
  threads,
  total,
  openId,
  onOpen,
  filter,
  onFilter,
  repos,
  agents,
  now,
}: {
  /** The threads the filter keeps. */
  threads: readonly AgentThread[];
  /** How many there are before the filter, for the empty line. */
  total: number;
  openId: string | null;
  onOpen: (id: string) => void;
  filter: ThreadFilter;
  onFilter: (next: ThreadFilter) => void;
  repos: readonly string[];
  agents: readonly string[];
  now: Date;
}): React.ReactElement {
  const groups = useMemo(() => byDay(threads, now), [threads, now]);
  return (
    <section
      aria-label="Threads"
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div className="flex h-11 flex-none items-center gap-1.5 px-3">
        <label className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md border border-[hsl(var(--edge))] bg-card px-2 transition-colors focus-within:border-text-tertiary">
          <Search
            aria-hidden
            className="pointer-events-none size-3.5 flex-none text-text-tertiary"
          />
          <input
            type="search"
            aria-label="Search threads"
            placeholder="Search"
            value={filter.query}
            onChange={(event) =>
              onFilter({ ...filter, query: event.target.value })
            }
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.stopPropagation();
              if (filter.query) onFilter({ ...filter, query: "" });
              else event.currentTarget.blur();
            }}
            className="h-full min-w-0 flex-1 bg-transparent text-xs text-text-primary outline-none placeholder:text-text-tertiary [&::-webkit-search-cancel-button]:hidden"
          />
          {filter.query ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Clear the search"
              onClick={() => onFilter({ ...filter, query: "" })}
              className="size-5 flex-none rounded text-text-tertiary hover:text-text-primary [&_svg]:size-3"
            >
              <X />
            </Button>
          ) : null}
        </label>
        {repos.length > 1 && (
          <FilterChip
            label="Project"
            all="All projects"
            value={filter.repo}
            options={repos}
            nameOf={(repo) => repo}
            onChange={(repo) => onFilter({ ...filter, repo })}
          />
        )}
        {agents.length > 1 && (
          <FilterChip
            label="Agent"
            all="All agents"
            value={filter.agent}
            options={agents}
            nameOf={agentName}
            onChange={(agent) => onFilter({ ...filter, agent })}
          />
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {groups.length === 0 ? (
          <p className="px-4 py-6 text-sm text-text-tertiary">
            {total === 0
              ? "No threads yet."
              : "No thread matches. Clear the search or a filter."}
          </p>
        ) : (
          groups.map((group) => (
            <div key={group.label} role="group" aria-label={group.label}>
              <h3 className="flex h-8 items-end gap-1.5 px-4 pb-1.5 text-xs font-medium text-text-tertiary">
                {group.label}
                <span className="font-normal tabular-nums">
                  {group.threads.length}
                </span>
              </h3>
              {group.threads.map((thread) => (
                <ThreadRow
                  key={thread.id}
                  thread={thread}
                  open={thread.id === openId}
                  onOpen={onOpen}
                  now={now}
                />
              ))}
            </div>
          ))
        )}
      </div>
    </section>
  );
}

function ThreadRow({
  thread,
  open,
  onOpen,
  now,
}: {
  thread: AgentThread;
  open: boolean;
  onOpen: (id: string) => void;
  now: Date;
}): React.ReactElement {
  const agent = agentIdOf(thread.vendor);
  const where = [thread.repo, thread.branch].filter(Boolean).join(" on ");
  return (
    <button
      type="button"
      data-thread-id={thread.id}
      aria-current={open || undefined}
      onClick={() => onOpen(thread.id)}
      className={cn(
        "mx-1.5 flex w-[calc(100%-12px)] items-center gap-2.5 rounded-md px-2.5 py-[7px] text-left transition-colors duration-fast",
        open ? "bg-accent" : "hover:bg-accent/50",
        KM_FOCUS,
      )}
    >
      <span
        aria-hidden
        className="grid size-6 flex-none place-items-center rounded-full bg-muted"
      >
        {agent ? (
          <AgentLogo id={agent} size={14} className="opacity-70 grayscale" />
        ) : null}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span
          dir="auto"
          className={cn(
            "truncate text-[13px] font-medium leading-4",
            open ? "text-text-primary" : "text-text-secondary",
          )}
        >
          {threadTitle(thread)}
        </span>
        <span className="flex items-center gap-2 text-xs leading-4 text-text-tertiary">
          <span className="min-w-0 flex-1 truncate">
            {where || agentName(thread.vendor)}
          </span>
          <span className="flex-none tabular-nums">
            {agoLabel(thread.at, now)}
          </span>
        </span>
      </span>
    </button>
  );
}
