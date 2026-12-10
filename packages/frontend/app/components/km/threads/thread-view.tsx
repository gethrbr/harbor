/**
 * The middle of Threads: the chat itself, as Linear's agent chat shows one.
 * Your prompts are bubbles on the right, the agent's reply is plain text, and
 * Harbor's lines sit between them where they happened (rules sent with the
 * first prompt, updates as the work moved, rules sent again after
 * compaction). It opens on the newest words, at the bottom, as a chat does.
 *
 * The box at the foot saves a rule for the thread's project: the agent gets it
 * from Harbor on its next prompt, and so does every other agent there.
 */
import { useLayoutEffect, useRef } from "react";

import ReactMarkdown from "react-markdown";

import { AgentLogo } from "@/components/km/agent-logo";
import { dayLabel, timeLabel } from "@/components/km/model";
import { cn } from "@/lib/utils";

import {
  CHAT_TEXT,
  ChatAgentMessage,
  ChatBubble,
  ChatComposer,
  ChatDate,
  ChatEvent,
} from "./chat-parts";
import {
  agentIdOf,
  agentName,
  type AgentThread,
  type ChatLine,
  type ThreadEvent,
  threadTitle,
} from "./model";

/** Markdown in a reply: lists, bold, code and links; never raw HTML, never an image. */
const MARKDOWN_PARTS = { img: (): null => null };

const REPLY_TEXT = cn(
  "break-words",
  CHAT_TEXT,
  "[&_a]:underline [&_a]:underline-offset-2 [&_li]:mb-1 [&_ol]:mb-4 [&_ol]:list-decimal [&_ol]:pl-5 [&_p:last-child]:mb-0 [&_p]:mb-4 [&_strong]:font-semibold [&_ul]:mb-4 [&_ul]:list-disc [&_ul]:pl-5",
  "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-[13px]",
  "[&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-muted [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0",
  "[&_h1]:mb-2 [&_h1]:mt-5 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:mb-2 [&_h2]:mt-5 [&_h2]:text-base [&_h2]:font-semibold [&_h3]:mb-1.5 [&_h3]:mt-4 [&_h3]:font-semibold",
  "[&_table]:my-3 [&_table]:w-full [&_table]:text-[13px] [&_td]:border-b [&_td]:border-border [&_td]:py-1.5 [&_th]:border-b [&_th]:border-border [&_th]:py-1.5 [&_th]:text-left [&_th]:font-medium",
);

/** "1 update", "3 updates". */
function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export interface RuleTarget {
  /** Where the rule goes, as the person reads it: a project's name, or "every project". */
  name: string;
  /** "in harbor-cloud", or "in every project". */
  where: string;
  busy: boolean;
  save: (text: string) => Promise<boolean>;
}

/** What Harbor did, as its divider says it: one short line, no full stop. */
function eventSentence(kind: ThreadEvent["kind"], count: number): string {
  if (kind === "start") return "sent your rules with the first prompt";
  if (kind === "update") {
    return `sent ${plural(count, "update", "updates")} as the work moved`;
  }
  return count > 1
    ? `sent the rules again after ${count} compactions`
    : "sent the rules again after compaction";
}

type DrawnLine = ChatLine | { kind: "date"; at: string; label: string };

/** The chat's column, shared by the messages and the box under them: 46rem, as T3 Code's. */
const CHAT_COLUMN = "mx-auto w-full max-w-[calc(46rem+3rem)] px-6";

function isUser(line: DrawnLine | undefined): boolean {
  return line?.kind === "message" && line.message.role === "user";
}

/** The lines with a centred date over the first message and over each new day. */
function withDates(lines: readonly ChatLine[], now: Date): DrawnLine[] {
  const drawn: DrawnLine[] = [];
  let lastDay: string | null = null;
  for (const line of lines) {
    const at = line.kind === "message" ? line.message.at : line.event.at;
    if (at) {
      const day = new Date(at).toDateString();
      if (day !== lastDay) {
        drawn.push({
          kind: "date",
          at,
          label: `${dayLabel(at, now)} ${timeLabel(at)}`,
        });
        lastDay = day;
      }
    }
    drawn.push(line);
  }
  return drawn;
}

export function ThreadView({
  thread,
  lines,
  note,
  rule,
}: {
  thread: AgentThread;
  /** The chat to draw: the whole chat when it was read, else what Harbor kept. */
  lines: readonly ChatLine[];
  /** A small line over the chat saying what it shows, or null. */
  note: string | null;
  rule: RuleTarget | null;
}): React.ReactElement {
  const agent = agentName(thread.vendor);
  const agentId = agentIdOf(thread.vendor);
  const drawn = withDates(lines, new Date());
  const scroller = useRef<HTMLDivElement>(null);

  // A chat opens on its newest words and stays there while they change (the
  // box under it settling its height, a reply arriving), until the person
  // scrolls up to read; back at the foot, it follows again.
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const toFoot = (): void => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    };
    toFoot();
    const watch = new ResizeObserver(toFoot);
    watch.observe(el);
    if (el.firstElementChild) watch.observe(el.firstElementChild);
    return () => watch.disconnect();
  }, []);

  return (
    <article
      aria-label={threadTitle(thread)}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <header className="flex h-11 flex-none items-center gap-2 border-b border-border px-5">
        {agentId && <AgentLogo id={agentId} size={14} />}
        <h2
          dir="auto"
          className="min-w-0 truncate text-left text-[13px] font-medium text-text-primary"
        >
          {threadTitle(thread)}
        </h2>
      </header>

      <div
        ref={scroller}
        onScroll={(event) => {
          const el = event.currentTarget;
          pinned.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 32;
        }}
        className="quiet-scrollbar min-h-0 flex-1 overflow-y-auto"
      >
        <div className={cn(CHAT_COLUMN, "flex flex-col pb-10 pt-6")}>
          {note && (
            <p className="mb-5 text-center text-xs text-neutral-500">{note}</p>
          )}
          {drawn.map((line, index) => {
            const joinsAbove = isUser(drawn[index - 1]) && isUser(line);
            const joinsBelow = isUser(line) && isUser(drawn[index + 1]);
            return (
              <div
                key={index}
                className={index === 0 ? "" : joinsAbove ? "mt-1" : "mt-4"}
              >
                {line.kind === "date" ? (
                  <ChatDate at={line.at}>{line.label}</ChatDate>
                ) : line.kind === "event" ? (
                  <ChatEvent>
                    {eventSentence(line.event.kind, line.count)}
                  </ChatEvent>
                ) : line.message.role === "user" ? (
                  <ChatBubble
                    text={line.message.text}
                    at={line.message.at}
                    joinsAbove={joinsAbove}
                    joinsBelow={joinsBelow}
                  />
                ) : (
                  <ChatAgentMessage
                    text={line.message.text}
                    at={line.message.at}
                  >
                    <div dir="auto" className={REPLY_TEXT}>
                      <ReactMarkdown components={MARKDOWN_PARTS}>
                        {line.message.text}
                      </ReactMarkdown>
                    </div>
                  </ChatAgentMessage>
                )}
              </div>
            );
          })}
          {!lines.some(
            (line) => line.kind === "message" && line.message.role === "agent",
          ) && (
            <p className="pt-1 text-[15px] leading-6 text-text-tertiary">
              No reply kept yet. {agent} may still be working.
            </p>
          )}
        </div>
      </div>

      {rule && (
        <div className={cn(CHAT_COLUMN, "w-full flex-none pb-5 pt-2")}>
          <ChatComposer
            key={thread.id}
            placeholder={`Add a rule for ${rule.name}…`}
            label="Save the rule"
            hint={`Every agent ${rule.where} gets it on its next prompt.`}
            busy={rule.busy}
            onSubmit={rule.save}
          />
        </div>
      )}
    </article>
  );
}
