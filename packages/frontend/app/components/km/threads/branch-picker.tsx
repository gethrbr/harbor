/**
 * The New chat's one worktree control, in plain words: "Same folder" when off,
 * "Separate copy" when on (a git worktree on a new harbor/ branch). Its popover
 * holds the switch and, while it is on, "Start from": the branch the copy
 * starts from, the folder's current branch unless another is picked, the repo's
 * branches newest commit first, local then the remotes' (read by the desktop
 * app, `worktreeBranches` in thread-worktrees.ts). Type to find, Up and Down,
 * Enter, Escape.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";

import * as PopoverPrimitive from "@radix-ui/react-popover";
import { useQuery } from "@tanstack/react-query";
import { Copy, Folder, Search } from "lucide-react";

import {
  COMPOSER_CONTROL,
  ControlCaret,
} from "@/components/km/threads/composer";
import { PopoverSurface } from "@/components/km/threads/composer-motion";
import { listMove } from "@/components/km/threads/list-keys";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

export interface BaseBranch {
  readonly name: string;
  readonly remote: boolean;
}

export type WorktreeBranchesReply =
  | { ok: true; current: string | null; branches: BaseBranch[] }
  | { ok: false; error: string };

interface BranchesBridge {
  worktreeBranches?: (request: {
    cwd: string;
  }) => Promise<WorktreeBranchesReply>;
}

function branchesBridge(): BranchesBridge | null {
  if (typeof window === "undefined") return null;
  return (window.harbor as BranchesBridge | undefined) ?? null;
}

type Listed = Extract<WorktreeBranchesReply, { ok: true }>;

/** The list, when the app read one. */
function listed(
  reply: WorktreeBranchesReply | null | undefined,
): Listed | null {
  return reply && reply.ok === true ? (reply as Listed) : null;
}

/** Whether this app can list branches (an older one cannot: no picker then). */
export function canPickBranch(): boolean {
  return Boolean(branchesBridge()?.worktreeBranches);
}

/** The branches matching the words, local first, keeping the newest-first order inside each. */
export function filterBranches(
  branches: readonly BaseBranch[],
  query: string,
): BaseBranch[] {
  const words = query.trim().toLowerCase();
  const found = words
    ? branches.filter((branch) => branch.name.toLowerCase().includes(words))
    : [...branches];
  return [
    ...found.filter((branch) => !branch.remote),
    ...found.filter((branch) => branch.remote),
  ];
}

export function WorktreePicker({
  folder,
  on,
  base,
  onChange,
  agent,
  disabled = false,
}: {
  folder: string;
  /** The agent the box is set to, by name: "Claude Code". */
  agent: string;
  /** The chat runs in a new worktree. */
  on: boolean;
  /** The branch picked; null is the folder's current one. */
  base: string | null;
  onChange: (next: { worktree: boolean; base: string | null }) => void;
  disabled?: boolean;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const switchId = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const read = branchesBridge()?.worktreeBranches;
  const { data } = useQuery<WorktreeBranchesReply | null>({
    queryKey: ["km", "threads", "worktree-branches", folder],
    queryFn: async () => (read ? read({ cwd: folder }) : null),
    enabled: Boolean(read) && (on || open),
    staleTime: 10_000,
  });
  const reply = listed(data);
  const current = reply?.current ?? null;
  const shown = useMemo(
    () => filterBranches(reply?.branches ?? [], query),
    [reply, query],
  );
  const chosen = base ?? current;

  useEffect(() => {
    const at = chosen ? shown.findIndex((b) => b.name === chosen) : -1;
    setActive(at >= 0 && !query ? at : 0);
    // Only a new list moves the highlight, not each pick.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [shown]);

  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>(`[data-row="${active}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  const pick = (branch: BaseBranch | undefined): void => {
    if (!branch) return;
    // The current branch is the default: keep none picked.
    onChange({
      worktree: true,
      base: branch.name === current ? null : branch.name,
    });
    setOpen(false);
  };
  const toggle = (): void => {
    onChange({ worktree: !on, base: on ? null : base });
    if (!on) window.requestAnimationFrame(() => search.current?.focus());
  };
  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setQuery("");
      }}
    >
      <PopoverPrimitive.Trigger
        disabled={disabled}
        aria-label={
          on
            ? `Separate copy: on, from ${chosen ?? "the current commit"}`
            : "Separate copy: off, works in this folder"
        }
        title={
          on
            ? `${agent} works in a separate copy of this project, starting from ${chosen ?? "the current commit"}`
            : `${agent} works right in this folder`
        }
        className={cn(
          COMPOSER_CONTROL,
          on
            ? "bg-text-primary/[0.08] text-text-primary [&>svg]:text-text-primary"
            : "text-text-tertiary",
        )}
      >
        {on ? <Copy aria-hidden /> : <Folder aria-hidden />}
        <span>{on ? "Separate copy" : "Same folder"}</span>
        <ControlCaret />
      </PopoverPrimitive.Trigger>
      <PopoverSurface
        open={open}
        side="bottom"
        className="flex max-h-[24rem] w-[20rem] flex-col overflow-hidden"
        onOpenAutoFocus={(event) => {
          // Focus goes inside, so the trigger shows no focus ring while open.
          event.preventDefault();
          if (on) search.current?.focus();
          else document.getElementById(switchId)?.focus();
        }}
      >
        <div className="flex flex-none items-start gap-3 border-b border-border px-3.5 py-3">
          <label htmlFor={switchId} className="min-w-0 flex-1 cursor-default">
            <span className="block text-xs font-medium text-text-primary">
              Work in a separate copy
            </span>
            <span className="mt-0.5 block text-2xs leading-4 text-text-tertiary">
              {agent} works on its own branch in a copy of this project. Your
              folder stays as it is until you bring the changes over.
            </span>
          </label>
          <Switch
            id={switchId}
            checked={on}
            onCheckedChange={toggle}
            aria-label="Work in a separate copy"
            className="mt-0.5"
          />
        </div>
        {on && (
          <>
            <p className="flex-none px-3.5 pb-1.5 pt-2.5 text-2xs font-medium text-text-tertiary">
              Start from
            </p>
            {/* A field that looks like one: the input edge, a lifted fill. */}
            <div className="relative flex-none px-3.5 pb-2">
              <Search
                aria-hidden
                className="pointer-events-none absolute left-[1.375rem] top-1/2 size-3.5 -translate-y-[calc(50%+0.25rem)] text-text-tertiary"
              />
              <Input
                ref={search}
                value={query}
                role="combobox"
                aria-expanded
                aria-controls="new-chat-branches"
                aria-activedescendant={
                  shown.length > 0 ? `new-chat-branch-${active}` : undefined
                }
                aria-autocomplete="list"
                aria-label="Search branches"
                placeholder="Find a branch"
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  const to = listMove(event.key, active, shown.length, {
                    query,
                  });
                  if (to !== null) {
                    event.preventDefault();
                    setActive(to);
                  } else if (event.key === "Enter") {
                    event.preventDefault();
                    pick(shown[active]);
                  }
                }}
                className="h-8 bg-text-primary/[0.04] pl-7 text-xs text-text-primary shadow-none placeholder:text-text-tertiary md:text-xs"
              />
            </div>
            <div aria-hidden className="h-px flex-none bg-border" />
            <div
              ref={list}
              id="new-chat-branches"
              role="listbox"
              aria-label="Branches"
              className="quiet-scrollbar min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5"
            >
              {!reply ? (
                <p className="px-2.5 py-3 text-xs text-text-tertiary">
                  {read
                    ? "Reading branches..."
                    : "Restart Harbor to pick a branch."}
                </p>
              ) : shown.length === 0 ? (
                <p className="px-2.5 py-3 text-xs text-text-tertiary">
                  No branch matches.
                </p>
              ) : (
                shown.map((branch, index) => (
                  <div
                    key={`${branch.remote ? "r" : "l"}:${branch.name}`}
                    id={`new-chat-branch-${index}`}
                    data-row={index}
                    role="option"
                    aria-selected={branch.name === chosen}
                    tabIndex={-1}
                    onPointerMove={() => {
                      if (index !== active) setActive(index);
                    }}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => pick(branch)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        pick(branch);
                      }
                    }}
                    className={cn(
                      "flex h-[30px] cursor-default select-none items-center gap-2 rounded-md pl-2 pr-2.5",
                      index === active && "bg-text-primary/[0.06]",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 flex-none rounded-full",
                        branch.name === chosen
                          ? "bg-text-primary"
                          : "bg-transparent",
                      )}
                    />
                    <span className="min-w-0 truncate font-mono text-xs text-text-primary">
                      {branch.name}
                    </span>
                    {(branch.name === current || branch.remote) && (
                      <span className="ml-auto flex-none pl-3 text-2xs text-text-tertiary">
                        {branch.name === current ? "current" : "remote"}
                      </span>
                    )}
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </PopoverSurface>
    </PopoverPrimitive.Root>
  );
}
