/**
 * A combined chat's first row: the chats it took in, each opening that chat,
 * what Harbor carried from them, and "See what was sent" for the exact text
 * the agent got. Read from the first message itself (`splitCombined`), so it
 * shows the same on any computer.
 */
import { useState } from "react";

import { ChevronDown, Combine } from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { splitCombined } from "./combine";
import { logoIdOf } from "./model";
import { useOpenChat } from "./use-session-agents";

const BUTTON = cn(
  "inline-flex h-7 select-none items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium outline-none transition-[background-color,transform] duration-press motion-safe:active:scale-[0.97]",
  KM_FOCUS,
);

function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

export function CombineCard({
  text,
  agent,
}: {
  /** The whole first message: what Harbor carried, then the person's words. */
  text: string;
  /** The agent the chats were combined into, as the chat names it ("Codex"). */
  agent: string;
}): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const openChat = useOpenChat();
  const combined = splitCombined(text);
  if (!combined) return null;
  const carried = [
    "each chat as text",
    "the files each changed",
    ...(combined.rules > 0
      ? [`${count(combined.rules, "rule")} Harbor learned in them`]
      : []),
  ];
  return (
    <section
      data-combine-card
      aria-label={`Combined ${count(combined.chats.length, "chat")}`}
      className="mt-4 rounded-3xl border border-border bg-muted/50"
    >
      <header className="flex items-center gap-2 px-3.5 pt-3">
        <Combine aria-hidden className="size-3.5 text-text-tertiary" />
        <h3 className="text-xs font-medium text-text-primary">
          Combined {count(combined.chats.length, "chat")} into {agent}
        </h3>
      </header>
      <ul className="flex flex-col px-2 pt-1.5">
        {combined.chats.map((chat) => {
          const logo = logoIdOf(chat.vendor);
          return (
            <li key={chat.id}>
              <button
                type="button"
                onClick={() => openChat(chat.id)}
                title={`Open "${chat.title}"`}
                className={cn(
                  "flex h-7 w-full min-w-0 items-center gap-2 rounded-lg px-1.5 text-left text-xs transition-colors duration-press hover:bg-text-primary/[0.06]",
                  KM_FOCUS,
                )}
              >
                {logo ? (
                  <AgentLogo id={logo} size={14} className="size-3.5" />
                ) : (
                  <span aria-hidden className="size-3.5 flex-none" />
                )}
                <span
                  dir="auto"
                  className="min-w-0 flex-1 truncate text-text-primary"
                >
                  {chat.title}
                </span>
                {chat.branch && (
                  <span className="max-w-[40%] flex-none truncate font-mono text-2xs text-text-tertiary">
                    {chat.branch}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      <p className="px-3.5 pt-1.5 text-xs leading-5 text-text-secondary">
        Harbor carried {carried.join(", ")}. {agent} answers first with one
        summary of them all, and changes nothing until you say so.
      </p>
      <div className="flex flex-wrap items-center gap-1.5 px-3 pb-3 pt-3">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((was) => !was)}
          className={cn(
            BUTTON,
            "text-text-secondary hover:bg-text-primary/[0.06] hover:text-text-primary",
          )}
        >
          See what was sent
          <ChevronDown
            aria-hidden
            className={cn(
              "size-3 transition-transform duration-press",
              open && "rotate-180",
            )}
          />
        </button>
      </div>
      {open && (
        <pre
          aria-label="What Harbor sent"
          className="quiet-scrollbar mx-3.5 mb-3 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-card px-3 py-2 font-mono text-2xs leading-4 text-text-secondary"
        >
          {combined.sent}
        </pre>
      )}
    </section>
  );
}
