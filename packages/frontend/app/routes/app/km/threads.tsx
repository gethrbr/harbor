/**
 * `/threads`: every agent chat on this computer, with what Harbor did in it
 * (HARBOR_CODE_PLAN.md, step 1). The list on the left, the open chat with its
 * memory lines in the middle, and "Memory in this thread" on the right; on a
 * narrow window that card opens from the bar's Memory button. j and k walk
 * the list; the box under the chat saves a rule for the thread's project.
 *
 * The desktop app reads the threads with `harbor threads --json`. A plain
 * browser cannot, so the page says to open the app.
 */
import { useEffect, useMemo, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { MessagesSquare } from "lucide-react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";

import { useSummary } from "@/components/km/api";
import { EmptyState } from "@/components/km/empty-state";
import { QUIET_BUTTON } from "@/components/km/filter-bar";
import { useWriteItems } from "@/components/km/item-writes";
import { Loading, PageBar } from "@/components/km/parts";
import { KM_NAMES } from "@/components/km/paths";
import { MANAGER_TOAST, managerError } from "@/components/km/rule-panel";
import { undoAll } from "@/components/km/skill-sheet";
import { MemoryCard } from "@/components/km/threads/memory-card";
import {
  type AgentThread,
  agentName,
  chatLines,
  filterThreads,
  snapshotLines,
  type ThreadDetail,
  type ThreadFilter,
  threadAgents,
  threadRepos,
  threadsBridge,
} from "@/components/km/threads/model";
import { ThreadList } from "@/components/km/threads/thread-list";
import {
  type RuleTarget,
  ThreadView,
} from "@/components/km/threads/thread-view";
import { LoadError } from "@/components/shared/load-error";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function meta(): { title: string }[] {
  return [{ title: `${KM_NAMES.threads} | Harbor` }];
}

const THREADS_KEY = ["km", "threads"] as const;

/** A project as the summary names it. */
interface ProjectName {
  id: string;
  name: string;
}

/**
 * The project a thread ran in; null when Harbor has none for it. Harbor names
 * a project by its folder (`~/harbor` is "harbor") while a thread's repo name
 * comes from its git remote ("harbor-cloud"), so the folder is tried first.
 */
function projectOf(
  thread: AgentThread,
  repos: readonly ProjectName[],
): ProjectName | null {
  const folder = thread.cwd?.split("/").filter(Boolean).pop() ?? null;
  for (const name of [folder, thread.repo]) {
    const found = name ? repos.find((repo) => repo.name === name) : undefined;
    if (found) return found;
  }
  return null;
}

/** True while a key press belongs to a field, not to the list. */
function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
  );
}

/** Why the page cannot read threads here, or null when it can. */
function cannotRead(): { title: string; description: string } | null {
  const bridge = threadsBridge();
  if (!bridge) {
    return {
      title: "Open the Harbor app to see your threads",
      description:
        "Threads are read from this computer, which only the desktop app can do. Run harbor app, or harbor threads in your terminal.",
    };
  }
  if (!bridge.threads) {
    return {
      title: "Restart Harbor to see your threads",
      description:
        "This copy of the app was opened before Threads arrived. Quit Harbor and open it again.",
    };
  }
  return null;
}

async function readChat(id: string): Promise<ThreadDetail> {
  const read = threadsBridge()?.thread;
  if (!read) throw new Error("This copy of the app cannot read a whole chat.");
  const reply = await read(id);
  if (!reply.ok) throw new Error(reply.error);
  return reply.thread;
}

async function readThreads(): Promise<AgentThread[]> {
  const read = threadsBridge()?.threads;
  if (!read) return [];
  const reply = await read();
  if (!reply.ok) throw new Error(reply.error);
  return reply.threads;
}

export default function ThreadsPage(): React.ReactElement {
  const blocked = cannotRead();
  const { data, error, isPending, refetch, isRefetching } = useQuery({
    queryKey: THREADS_KEY,
    queryFn: readThreads,
    enabled: blocked === null,
    refetchInterval: 15_000,
  });
  const [params, setParams] = useSearchParams();
  const [filter, setFilter] = useState<ThreadFilter>({
    query: "",
    repo: null,
    agent: null,
  });
  const [memoryOpen, setMemoryOpen] = useState(false);
  // One clock for the whole render, so every row's "4m" agrees.
  const now = new Date();

  const threads = useMemo(() => data ?? [], [data]);
  const shown = useMemo(
    () => filterThreads(threads, filter),
    [threads, filter],
  );
  const repos = useMemo(() => threadRepos(threads), [threads]);
  const agents = useMemo(() => threadAgents(threads), [threads]);
  const askedId = params.get("thread");
  const open = shown.find((t) => t.id === askedId) ?? shown[0] ?? null;

  const openThread = (id: string): void => {
    const next = new URLSearchParams(params);
    next.set("thread", id);
    setParams(next, { replace: true });
  };

  // j and k (or the arrows) walk the list, as on every list in Harbor.
  const openIndex = open ? shown.indexOf(open) : -1;
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (typing(event.target)) return;
      const step =
        event.key === "j" || event.key === "ArrowDown"
          ? 1
          : event.key === "k" || event.key === "ArrowUp"
            ? -1
            : 0;
      if (step === 0 || shown.length === 0) return;
      event.preventDefault();
      const next =
        shown[Math.min(shown.length - 1, Math.max(0, openIndex + step))];
      if (!next) return;
      const nextParams = new URLSearchParams(window.location.search);
      nextParams.set("thread", next.id);
      setParams(nextParams, { replace: true });
      document
        .querySelector(`[data-thread-id="${CSS.escape(next.id)}"]`)
        ?.scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shown, openIndex, setParams]);

  // The box under the chat saves a rule for the thread's project.
  const summary = useSummary();
  const write = useWriteItems();
  const project = open ? projectOf(open, summary.data?.repos ?? []) : null;
  // The open thread's whole chat, where this app can read it; until it comes
  // (or in an app from before it), the chat is what the list already has.
  const canReadChat = Boolean(threadsBridge()?.thread);
  const chat = useQuery({
    queryKey: [...THREADS_KEY, "chat", open?.id ?? null, open?.at ?? null],
    queryFn: () => readChat(open?.id ?? ""),
    enabled: open !== null && canReadChat,
    placeholderData: (previous, query) =>
      query?.queryKey[3] === open?.id ? previous : undefined,
  });
  const detail = chat.data ?? null;
  const lines = useMemo(
    () =>
      detail
        ? chatLines(detail.messages, detail.events)
        : open
          ? snapshotLines(open)
          : [],
    [detail, open],
  );
  const chatNote = !open
    ? null
    : detail?.source === "transcript"
      ? detail.truncated
        ? "Older messages are left out."
        : null
      : `Harbor keeps the last ${open.prompts.length} prompts of a chat. The whole chat is in ${agentName(open.vendor)}.`;

  const rule: RuleTarget | null = open
    ? {
        name: project?.name ?? "every project",
        where: project ? `in ${project.name}` : "in every project",
        busy: write.isPending,
        save: (text) =>
          new Promise<boolean>((resolve) => {
            write.mutate(
              {
                type: "add",
                text,
                target: { kind: "harbor", repoId: project?.id ?? null },
              },
              {
                onSuccess: ({ historyIds, wroteFiles }) => {
                  resolve(true);
                  toast.success("Rule saved", {
                    ...MANAGER_TOAST,
                    description: `Every agent ${project ? `in ${project.name}` : "in every project"} gets it from Harbor on its next prompt.`,
                    action:
                      historyIds.length > 0
                        ? {
                            label: "Undo",
                            onClick: () => void undoAll(historyIds, wroteFiles),
                          }
                        : undefined,
                  });
                },
                onError: (failure) => {
                  resolve(false);
                  managerError(
                    "The rule was not saved",
                    failure instanceof Error ? failure.message : undefined,
                  );
                },
              },
            );
          }),
      }
    : null;

  if (blocked) {
    return (
      <>
        <PageBar title={KM_NAMES.threads} />
        <EmptyState
          icon={MessagesSquare}
          title={blocked.title}
          description={blocked.description}
        />
      </>
    );
  }
  if (error) {
    return (
      <>
        <PageBar title={KM_NAMES.threads} />
        <LoadError
          what="your threads"
          hint={error instanceof Error ? error.message : undefined}
          onRetry={() => void refetch()}
          retrying={isRefetching}
        />
      </>
    );
  }
  if (isPending) {
    return (
      <>
        <PageBar title={KM_NAMES.threads} />
        <Loading what="your threads" />
      </>
    );
  }
  if (threads.length === 0) {
    return (
      <>
        <PageBar title={KM_NAMES.threads} />
        <EmptyState
          icon={MessagesSquare}
          title="No threads yet"
          description="Start a chat in any agent Harbor is on. It shows up here with what Harbor sent, stopped and learned in it."
        />
      </>
    );
  }

  return (
    <>
      <PageBar
        title={KM_NAMES.threads}
        sub={threads.length.toLocaleString("en-US")}
        actions={
          open ? (
            <Button
              variant="ghost"
              aria-pressed={memoryOpen}
              onClick={() => setMemoryOpen((shownNow) => !shownNow)}
              className={cn(QUIET_BUTTON, "min-[1380px]:hidden")}
            >
              Memory
            </Button>
          ) : undefined
        }
      />
      <div className="relative flex min-h-0 flex-1 border-t border-border">
        <div className="flex min-h-0 w-[clamp(280px,30%,360px)] flex-none flex-col border-r border-border">
          <ThreadList
            threads={shown}
            total={threads.length}
            openId={open?.id ?? null}
            onOpen={openThread}
            filter={filter}
            onFilter={setFilter}
            repos={repos}
            agents={agents}
            now={now}
          />
        </div>
        {open ? (
          <ThreadView
            key={open.id}
            thread={open}
            lines={lines}
            note={chatNote}
            rule={rule}
          />
        ) : (
          <p className="flex-1 px-10 py-10 text-sm text-text-tertiary">
            Pick a thread on the left.
          </p>
        )}
        {open && (
          <MemoryCard
            thread={open}
            className={cn(
              "w-[264px] flex-none border-l border-border",
              // Wide: always beside the chat. Narrow: over the chat's right
              // edge while the bar's Memory button is on.
              "hidden min-[1380px]:flex",
              memoryOpen &&
                "absolute bottom-0 right-0 top-0 z-10 flex bg-background shadow-lifted min-[1380px]:static min-[1380px]:shadow-none",
            )}
          />
        )}
      </div>
    </>
  );
}
