/**
 * "Where you left off": on a new chat, the last chats in the folder's repo, any agent, that
 * Harbor sends the agent with the first message (the prompt hook's `<left_off>`,
 * `cli/src/hooks/_left-off.mjs`). The header says that in plain words, a switch says whether
 * this chat gets them ("Included" / "Left out"), and "See what it gets" opens the exact text
 * the agent will read. Each row is a chat: its agent, its title, the first sentence of its
 * last reply, and when. The newest chat also shows its work: the agent's own plan (its last
 * to-do list, done steps struck through) and the files it changed, with "Continue the open
 * step" to put that step in the box. Nothing here is written by a model.
 */
import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { Check } from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

import {
  agentIdOf,
  type LeftOffChat,
  type ThreadPlanItem,
  threadsBridge,
} from "./model";
import { ROW } from "./panel-frame";

/** "just now", "12 min ago", "3h ago", "yesterday", "4 days ago". */
export function leftOffAgo(at: string, now: number = Date.now()): string {
  const ms = now - Date.parse(at);
  if (!Number.isFinite(ms) || ms < 60_000) return "just now";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days <= 1 ? "yesterday" : `${days} days ago`;
}

/** What the card shows: the chats, and the exact text the agent gets with them. */
export interface LeftOff {
  chats: readonly LeftOffChat[];
  block: string | null;
}

const NONE: LeftOff = { chats: [], block: null };

/**
 * The folder's last chats, or none when the app cannot say (an older app, a folder Harbor
 * does not follow). `exclude` leaves chats out with all their sessions: the one open beside.
 */
export function useLeftOff(
  folder: string | null,
  exclude: readonly string[] = [],
): LeftOff {
  const read = threadsBridge()?.leftOff;
  const query = useQuery({
    queryKey: ["threads", "left-off", folder, exclude.join(",")],
    enabled: folder !== null && read !== undefined,
    staleTime: 30_000,
    queryFn: async (): Promise<LeftOff> => {
      if (!folder || !read) return NONE;
      const reply = await read({ cwd: folder, exclude: [...exclude] });
      return reply.ok
        ? { chats: reply.chats, block: reply.block ?? null }
        : NONE;
    },
  });
  return query.data ?? NONE;
}

/** The first step of a chat's plan that is not done, or null. */
export function nextOpenStep(chat: LeftOffChat | undefined): string | null {
  return chat?.plan?.find((item) => !item.done)?.text ?? null;
}

/** The words "Continue the open step" puts in the box. */
export function continueText(step: string): string {
  return `Continue: ${step}`;
}

/** A chat's plan as a quiet checklist: a done step ticked and struck through. */
function PlanSteps({
  plan,
}: {
  plan: readonly ThreadPlanItem[];
}): React.ReactElement {
  return (
    <ul aria-label="Its plan" className="mt-1 flex flex-col gap-0.5">
      {plan.map((item, index) => (
        <li
          key={`${index}:${item.text}`}
          className="flex min-w-0 items-start gap-2 text-xs leading-5"
        >
          <span
            aria-hidden
            className={cn(
              "mt-[3px] grid size-3.5 flex-none place-items-center rounded-[4px] border",
              item.done
                ? "border-transparent bg-muted text-text-tertiary"
                : "border-border",
            )}
          >
            {item.done && <Check className="size-2.5" strokeWidth={3} />}
          </span>
          <span
            dir="auto"
            className={cn(
              "min-w-0 flex-1",
              item.done
                ? "text-text-tertiary line-through decoration-text-tertiary"
                : "text-text-primary",
            )}
          >
            <span className="sr-only">{item.done ? "Done: " : "Open: "}</span>
            {item.text}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The repo's name as the card says it: the folder's last part. */
function repoName(folder: string): string {
  const parts = folder.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? folder;
}

/** "your last chat", "your last 3 chats". */
function lastChats(count: number): string {
  return count === 1 ? "your last chat" : `your last ${count} chats`;
}

export function LeftOffCard({
  agent,
  folder,
  leftOff,
  carry,
  onCarry,
  onContinue,
  now,
}: {
  /** The agent the box starts, as the person reads it. */
  agent: string;
  folder: string;
  leftOff: LeftOff;
  /** False when the person switched it off for this chat. */
  carry: boolean;
  onCarry: (carry: boolean) => void;
  /** Put "Continue: <step>" in the box; absent where the box cannot take it. */
  onContinue?: (text: string) => void;
  /** For tests: the clock the times are read against. */
  now?: number;
}): React.ReactElement | null {
  const [seeing, setSeeing] = useState(false);
  const { chats, block } = leftOff;
  if (chats.length === 0) return null;
  const repo = repoName(folder);
  const which = `${lastChats(chats.length)} in ${repo}`;
  // Only the newest chat shows its work, so the card stays short.
  const next = nextOpenStep(chats[0]);
  return (
    <section
      aria-label="Where you left off"
      className="mb-5 flex flex-col gap-1.5 px-4"
    >
      <div className="flex min-h-6 items-center gap-3">
        <h4 className="min-w-0 flex-1 truncate text-xs font-medium leading-5 text-text-secondary">
          {carry
            ? `${agent} starts knowing ${which}`
            : `${agent} starts without ${which}`}
        </h4>
        <label className="flex flex-none cursor-pointer items-center gap-2 text-2xs text-text-tertiary">
          {carry ? "Included" : "Left out"}
          <Switch
            checked={carry}
            onCheckedChange={onCarry}
            aria-label={`Send ${which} to ${agent}`}
          />
        </label>
      </div>
      <ul
        className={cn(
          "flex flex-col transition-opacity duration-fast",
          !carry && "opacity-50",
        )}
      >
        {chats.map((chat, index) => {
          const id = agentIdOf(chat.vendor);
          const plan = index === 0 ? (chat.plan ?? []) : [];
          const files = index === 0 ? (chat.files ?? []) : [];
          return (
            <li
              key={chat.sessionId}
              className={cn(ROW, "items-start gap-2.5 py-1.5")}
            >
              <span className="grid h-5 w-3.5 flex-none place-items-center">
                {id ? (
                  <AgentLogo id={id} size={14} />
                ) : (
                  <span className="size-1.5 rounded-full bg-text-tertiary" />
                )}
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-baseline gap-3">
                  <span
                    dir="auto"
                    title={chat.title}
                    className="min-w-0 flex-1 truncate text-xs leading-5 text-text-primary"
                  >
                    {chat.title}
                  </span>
                  <span className="flex-none text-2xs tabular-nums text-text-tertiary">
                    {leftOffAgo(chat.at, now)}
                  </span>
                </span>
                {chat.summary !== "" && chat.summary !== chat.title && (
                  <span
                    dir="auto"
                    title={chat.summary}
                    className="truncate text-xs leading-5 text-text-secondary"
                  >
                    {chat.summaryFrom === "asks"
                      ? `Last asked: ${chat.summary}`
                      : chat.summary}
                  </span>
                )}
                {plan.length > 0 && <PlanSteps plan={plan} />}
                {files.length > 0 && (
                  <span className="mt-1 flex min-w-0 items-baseline gap-2 text-xs leading-5">
                    <span className="flex-none text-text-tertiary">Files</span>
                    <span
                      title={files.join(", ")}
                      className="min-w-0 truncate font-mono text-2xs text-text-secondary"
                    >
                      {files.join(" · ")}
                    </span>
                  </span>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      {(block || (next && onContinue)) && (
        <div className="flex items-center gap-1">
          {block && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setSeeing(true)}
              className="-ml-2 h-6 px-2 text-xs text-text-tertiary"
            >
              See what it gets
            </Button>
          )}
          {next && onContinue && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              title={continueText(next)}
              onClick={() => onContinue(continueText(next))}
              className={cn(
                "h-6 px-2 text-xs text-text-tertiary",
                !block && "-ml-2",
              )}
            >
              Continue the open step
            </Button>
          )}
          <Dialog open={seeing} onOpenChange={setSeeing}>
            <DialogContent className="max-w-xl gap-3 p-5">
              <DialogHeader>
                <DialogTitle className="text-sm font-medium">
                  What {agent} gets with your first message
                </DialogTitle>
                <DialogDescription className="text-xs text-text-tertiary">
                  {carry
                    ? "Harbor adds this before your message, word for word. Any rule Harbor learned in this repo since these chats is added too."
                    : "Left out of this chat. Switch it back on to send it."}
                </DialogDescription>
              </DialogHeader>
              <pre className="quiet-scrollbar max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-muted px-3 py-2.5 font-mono text-2xs leading-5 text-text-secondary">
                {block}
              </pre>
            </DialogContent>
          </Dialog>
        </div>
      )}
    </section>
  );
}
