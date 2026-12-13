/**
 * Agent chats in ⌘K: find a chat by its words, repo, branch or agent and open
 * it, or start a new one (with a given agent). Chats are read from this
 * computer, which only the desktop app can do, so in a plain browser none of
 * this shows.
 */
import { useMemo } from "react";

import { useQuery } from "@tanstack/react-query";
import { defaultFilter } from "cmdk";
import { ArrowRight, MessageSquarePlus } from "lucide-react";

import { CommandGroup, CommandItem } from "@/components/ui/command";

import { AgentLogo } from "./agent-logo";
import {
  CHAT_VALUE_PREFIX,
  chatPath,
  chatPlace,
  chatScore,
  chatValue,
  newChatPath,
  pickChats,
} from "./chat-search";
import { KM_NAMES, KM_PATHS } from "./paths";
import {
  type AgentThread,
  agentIdOf,
  agentName,
  agoLabel,
  isWritableAgent,
  threadsBridge,
  threadTitle,
} from "./threads/model";
import { useAgentCatalog } from "./threads/model-picker";
import { useRunningThreads } from "./threads/use-thread-run";

/** The Threads page's own query key, so both read one cached list. */
const THREADS_KEY = ["km", "threads"] as const;

async function readThreads(): Promise<AgentThread[]> {
  const read = threadsBridge()?.threads;
  if (!read) return [];
  const reply = await read();
  if (!reply.ok) throw new Error(reply.error);
  return reply.threads;
}

/** True when this window can read agent chats: the desktop app, new enough. */
export function canReadChats(): boolean {
  return Boolean(threadsBridge()?.threads);
}

/** The chats on this computer, read while the palette is open; empty in a browser. */
export function useChatThreads(open: boolean): AgentThread[] {
  const readable = canReadChats();
  const { data } = useQuery({
    queryKey: THREADS_KEY,
    queryFn: readThreads,
    enabled: open && readable,
    staleTime: 15_000,
  });
  return readable ? (data ?? []) : [];
}

/**
 * The palette's filter: a chat row ranks by `chatScore`, so ⌘K and its tests
 * agree on what fits; rules and screens keep cmdk's own matching.
 */
export function paletteFilter(
  threads: readonly AgentThread[],
  now: Date,
): (value: string, search: string, keywords?: string[]) => number {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  return (value, search, keywords) => {
    if (!value.startsWith(CHAT_VALUE_PREFIX)) {
      return defaultFilter(value, search, keywords);
    }
    const thread = byId.get(value.slice(CHAT_VALUE_PREFIX.length));
    return thread ? chatScore(thread, search, now) : 0;
  };
}

/** The agent's logo in its colour, or its first letter when Harbor has none. */
function ChatLogo({ vendor }: { vendor: string }): React.ReactElement {
  const agent = agentIdOf(vendor);
  if (agent) return <AgentLogo id={agent} size={16} />;
  return (
    <span
      aria-hidden
      className="grid size-4 flex-none place-items-center rounded-full bg-muted text-[10px] font-medium uppercase text-text-tertiary"
    >
      {vendor.slice(0, 1)}
    </span>
  );
}

/** A soft teal dot and "Running" while the agent answers; still under reduced motion. */
function RunningMark(): React.ReactElement {
  return (
    <span className="flex flex-none items-center gap-1.5 text-xs text-sun">
      <span
        aria-hidden
        className="size-1.5 rounded-full bg-sun motion-safe:animate-pulse"
      />
      Running
    </span>
  );
}

export interface PaletteChatsProps {
  query: string;
  threads: readonly AgentThread[];
  now: Date;
  /** Close the palette and go there. */
  onGo: (to: string) => void;
}

/** The Chats group: the newest chats, or the ones that fit what is typed. */
export function PaletteChats({
  query,
  threads,
  now,
  onGo,
}: PaletteChatsProps): React.ReactElement | null {
  const running = useRunningThreads();
  const shown = useMemo(
    () => pickChats(threads, query, now),
    [threads, query, now],
  );
  if (!canReadChats() || shown.length === 0) return null;
  return (
    <CommandGroup heading={query.trim() === "" ? "Recent chats" : "Chats"}>
      {shown.map((thread) => {
        const title = threadTitle(thread);
        const place = chatPlace(thread);
        const live = running.has(thread.id);
        return (
          <CommandItem
            key={thread.id}
            value={chatValue(thread.id)}
            onSelect={() => onGo(chatPath(KM_PATHS.threads, thread.id))}
            aria-label={`${title}, ${agentName(thread.vendor)}${place ? `, ${place}` : ""}${live ? ", running" : ""}`}
          >
            <ChatLogo vendor={thread.vendor} />
            <span dir="auto" className="min-w-0 flex-1 truncate">
              {title}
            </span>
            {place && (
              <span className="min-w-0 max-w-[40%] flex-none truncate text-xs font-normal text-text-tertiary">
                {place}
              </span>
            )}
            {live ? (
              <RunningMark />
            ) : (
              <span className="w-8 flex-none text-right text-xs font-normal tabular-nums text-text-tertiary">
                {agoLabel(thread.at, now)}
              </span>
            )}
          </CommandItem>
        );
      })}
    </CommandGroup>
  );
}

/** Start a chat, with any agent or a given one, or open the Threads page. */
export function PaletteChatActions({
  onGo,
}: {
  onGo: (to: string) => void;
}): React.ReactElement | null {
  const catalog = useAgentCatalog();
  if (!canReadChats()) return null;
  const agents = catalog.filter(
    (entry) => entry.installed && isWritableAgent(entry.vendor),
  );
  return (
    <CommandGroup heading="Chat">
      <CommandItem
        value="New chat"
        keywords={["start", "agent", "thread"]}
        onSelect={() => onGo(newChatPath(KM_PATHS.threads))}
      >
        <MessageSquarePlus className="text-text-tertiary" />
        New chat
      </CommandItem>
      {agents.map((entry) => (
        <CommandItem
          key={entry.vendor}
          value={`New chat with ${entry.name}`}
          keywords={["start", "agent", "thread", entry.vendor]}
          onSelect={() => onGo(newChatPath(KM_PATHS.threads, entry.vendor))}
        >
          <ChatLogo vendor={entry.vendor} />
          New chat with {entry.name}
        </CommandItem>
      ))}
      <CommandItem
        value={`Go to ${KM_NAMES.threads}`}
        keywords={["chats", "agent chats"]}
        onSelect={() => onGo(KM_PATHS.threads)}
      >
        <ArrowRight className="text-text-tertiary" />
        Go to {KM_NAMES.threads}
      </CommandItem>
    </CommandGroup>
  );
}
