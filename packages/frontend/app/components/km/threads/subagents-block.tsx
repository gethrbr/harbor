/**
 * The subagents one turn started (Claude Code's Agent tool), drawn in the
 * chat where the turn is: a line that says how many and how they stand
 * ("3 agents working", "3 agents finished, 2m 14s"), then one 32px row per
 * agent: what it is, what it was sent to do, and while it works its last
 * step and a clock; once done, how long it took. A row opens to its steps
 * and its answer. Rows keep their height whatever they say, so a row that
 * changes never moves the chat; only a row the person opens grows.
 */
import { useEffect, useId, useState } from "react";

import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  Bot,
  Check,
  ChevronRight,
  CircleSlash,
  LoaderCircle,
  X,
} from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { CROSSFADE, STEP } from "./chat-motion";
import { ChatToolLine } from "./chat-parts";
import type { ThreadSubagent } from "./model";
import { ReplyMarkdown } from "./reply-markdown";
import { durationLabel } from "./scripts-model";
import { clockText, toolActivity } from "./stream-model";

/** An agent's answer as the row shows it: the reply's Markdown at the chat's 13px UI size. */
const ANSWER_TEXT = cn(
  "break-words text-[13px] leading-[1.55] text-text-primary",
  "[&_a]:underline [&_a]:underline-offset-2 [&_li]:mb-0.5 [&_ol]:mb-2 [&_ol]:list-decimal [&_ol]:ps-5 [&_p:last-child]:mb-0 [&_p]:mb-2 [&_strong]:font-semibold [&_ul]:mb-2 [&_ul]:list-disc [&_ul]:ps-5",
  "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-xs",
  "[&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-2.5 [&_pre_code]:bg-transparent [&_pre_code]:p-0",
  "[&_h1]:mb-1 [&_h1]:mt-3 [&_h1]:font-semibold [&_h2]:mb-1 [&_h2]:mt-3 [&_h2]:font-semibold [&_h3]:mb-1 [&_h3]:mt-3 [&_h3]:font-semibold [&>:first-child]:mt-0",
);

/** What an agent is, in a word: a teammate's name, its kind, or "Agent". */
export function subagentKind(agent: ThreadSubagent): string {
  if (agent.name) return agent.name;
  return agent.type === "general-purpose" ? "Agent" : agent.type;
}

/** "1 agent" or "3 agents". */
function agentsWord(count: number): string {
  return count === 1 ? "1 agent" : `${count} agents`;
}

/** From the first one's start to the last one's end, or the longest run when times are missing. */
function spanMs(agents: readonly ThreadSubagent[]): number | null {
  const starts = agents.flatMap((agent) =>
    agent.startedAt ? [Date.parse(agent.startedAt)] : [],
  );
  const ends = agents.flatMap((agent) =>
    agent.endedAt ? [Date.parse(agent.endedAt)] : [],
  );
  if (starts.length > 0 && ends.length > 0) {
    const span = Math.max(...ends) - Math.min(...starts);
    if (Number.isFinite(span) && span >= 0) return span;
  }
  const runs = agents.flatMap((agent) =>
    agent.durationMs === null ? [] : [agent.durationMs],
  );
  return runs.length > 0 ? Math.max(...runs) : null;
}

/**
 * The block's head: "3 agents working" while any runs (with how many are
 * done), else "3 agents finished, 2m 14s", saying any that failed or stopped.
 */
export function subagentsHeadline(agents: readonly ThreadSubagent[]): string {
  const running = agents.filter((agent) => agent.status === "running").length;
  const failed = agents.filter((agent) => agent.status === "failed").length;
  const stopped = agents.filter((agent) => agent.status === "stopped").length;
  if (running > 0) {
    const done = agents.length - running;
    return done > 0
      ? `${agentsWord(running)} working, ${done} done`
      : `${agentsWord(running)} working`;
  }
  const words = [`${agentsWord(agents.length)} finished`];
  if (failed > 0) words.push(`${failed} failed`);
  if (stopped > 0) words.push(`${stopped} stopped`);
  const span = spanMs(agents);
  if (span !== null) words.push(durationLabel(span));
  return words.join(", ");
}

/** The words at a row's end: its last step while it works, how long it took once done. */
export function subagentMeta(agent: ThreadSubagent): string {
  if (agent.status === "running") {
    return agent.lastStep
      ? toolActivity(agent.lastStep.name, agent.lastStep.detail)
      : "Starting";
  }
  if (agent.status === "failed") return "Failed";
  if (agent.status === "stopped") return "Stopped";
  return agent.durationMs === null ? "Done" : durationLabel(agent.durationMs);
}

/** A clock that ticks once a second while anything in the block runs. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}

function StatusGlyph({
  status,
}: {
  status: ThreadSubagent["status"];
}): React.ReactElement {
  if (status === "running") {
    return (
      <LoaderCircle
        aria-hidden
        className="stream-spin size-3 text-text-tertiary"
      />
    );
  }
  if (status === "failed") {
    return <X aria-hidden className="size-3 text-status-danger" />;
  }
  if (status === "stopped") {
    return <CircleSlash aria-hidden className="size-3 text-text-tertiary" />;
  }
  return <Check aria-hidden className="size-3 text-text-tertiary/70" />;
}

const STATUS_WORD: Record<ThreadSubagent["status"], string> = {
  running: "working",
  done: "done",
  failed: "failed",
  stopped: "stopped",
};

function SubagentRow({
  agent,
  now,
  reduced,
}: {
  agent: ThreadSubagent;
  now: number;
  reduced: boolean;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const running = agent.status === "running";
  const started = agent.startedAt ? Date.parse(agent.startedAt) : Number.NaN;
  const elapsed =
    running && Number.isFinite(started) ? clockText(now - started) : null;
  const meta = subagentMeta(agent);
  const kind = subagentKind(agent);
  const earlier = Math.max(0, agent.steps - agent.recentSteps.length);
  return (
    <li data-subagent={agent.id} data-status={agent.status}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`${kind}: ${agent.description}, ${STATUS_WORD[agent.status]}`}
        onClick={() => setOpen((was) => !was)}
        className={cn(
          "group/agent flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-start transition-colors duration-fast hover:bg-accent/60",
          KM_FOCUS,
        )}
      >
        <span className="grid size-4 flex-none place-items-center">
          <StatusGlyph status={agent.status} />
        </span>
        <span className="max-w-[9rem] flex-none truncate text-xs leading-5 text-text-tertiary">
          {kind}
        </span>
        <span
          dir="auto"
          className="min-w-0 flex-1 truncate text-[13px] leading-5 text-text-primary"
        >
          {agent.description}
        </span>
        <span
          className={cn(
            "min-w-0 max-w-[45%] flex-none truncate text-xs leading-5 text-text-tertiary",
            !running && "tabular-nums",
          )}
          title={meta}
        >
          {meta}
        </span>
        {elapsed !== null && (
          <span className="w-10 flex-none text-end text-xs leading-5 tabular-nums text-text-tertiary">
            {elapsed}
          </span>
        )}
        <ChevronRight
          aria-hidden
          className={cn(
            "size-3.5 flex-none text-text-tertiary transition-transform duration-base ease-out group-hover/agent:text-text-secondary motion-reduce:transition-none",
            open ? "rotate-90" : "rtl:-scale-x-100",
          )}
        />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            id={panelId}
            key="panel"
            initial={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }}
            animate={reduced ? { opacity: 1 } : { opacity: 1, height: "auto" }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }}
            transition={reduced ? CROSSFADE : STEP}
            className="overflow-hidden"
          >
            <div className="flex flex-col gap-2 pb-2 pe-2 ps-8 pt-1">
              {earlier > 0 && (
                <p className="flex h-7 items-center text-xs leading-5 text-text-tertiary">
                  {earlier === 1
                    ? "1 earlier step"
                    : `${earlier} earlier steps`}
                </p>
              )}
              {agent.recentSteps.length > 0 ? (
                <div className="relative -mt-2 flex flex-col first:mt-0">
                  {agent.recentSteps.length > 1 && (
                    // The rail, from the first icon's middle to the last one's.
                    <span
                      aria-hidden
                      className="absolute bottom-3.5 start-2.5 top-3.5 w-px bg-border"
                    />
                  )}
                  {agent.recentSteps.map((step, index) => (
                    <ChatToolLine
                      key={`${index} ${step.name}`}
                      name={step.name}
                      detail={step.detail}
                      state={
                        running && index === agent.recentSteps.length - 1
                          ? "running"
                          : "done"
                      }
                    />
                  ))}
                </div>
              ) : (
                <p className="text-xs leading-5 text-text-tertiary">
                  {running ? "No steps yet." : "It used no tools."}
                </p>
              )}
              {agent.answer !== null && (
                <div className="rounded-lg border-[0.5px] border-border bg-card px-3 py-2">
                  <p className="mb-1 text-xs leading-5 text-text-tertiary">
                    {agent.status === "failed" ? "Why it failed" : "Answer"}
                  </p>
                  <ReplyMarkdown text={agent.answer} className={ANSWER_TEXT} />
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </li>
  );
}

/** One turn's subagents as one quiet block in the chat. */
export function ChatSubagents({
  agents,
}: {
  agents: readonly ThreadSubagent[];
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  const anyRunning = agents.some((agent) => agent.status === "running");
  const now = useNow(anyRunning);
  return (
    <section aria-label="Subagents" className="flex flex-col py-1">
      <p className="flex h-7 min-w-0 items-center gap-2 text-xs leading-5">
        <span
          aria-hidden
          className={cn(
            "grid size-5 flex-none place-items-center rounded-md",
            anyRunning ? "text-text-primary" : "text-text-tertiary",
          )}
        >
          <Bot className="size-3.5" strokeWidth={1.75} />
        </span>
        <span className="truncate tabular-nums text-text-secondary">
          {subagentsHeadline(agents)}
        </span>
      </p>
      <ul className="mt-1 flex flex-col rounded-lg border-[0.5px] border-border p-0.5">
        {agents.map((agent) => (
          <SubagentRow
            key={agent.id}
            agent={agent}
            now={now}
            reduced={reduced}
          />
        ))}
      </ul>
    </section>
  );
}
