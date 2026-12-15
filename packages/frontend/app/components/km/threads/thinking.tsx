/**
 * The agent at work, under its answer while it runs: its own mark, breathing;
 * what it is doing now, with a tide rolling through the words ("Thinking", "Running
 * npm test", "Reading thread-view.tsx"); and how long it has been at it, as a
 * clock. It replaces the three dots every chat app shows.
 *
 * The clock writes its own text once a second, so a second passing never
 * re-renders the chat around it.
 */
import "./stream.css";

import { useEffect, useRef } from "react";

import { AnimatePresence, motion, useReducedMotion } from "framer-motion";

import { AgentLogo } from "@/components/km/agent-logo";
import { AGENTS, CHAT_ONLY_AGENTS, type LogoId } from "@/components/km/model";
import { HarbourMark } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { CROSSFADE, LABEL } from "./chat-motion";
import { clockText } from "./stream-model";

/** An agent's id from its name as the chat writes it ("Claude Code"). */
export function agentIdByName(name: string): LogoId | null {
  const found = [
    ...Object.values(AGENTS),
    ...Object.values(CHAT_ONLY_AGENTS),
  ].find((agent) => agent.name === name);
  return found ? found.id : null;
}

/**
 * Words a swell rolls through, letter by letter: the tide. Each letter is a
 * span, so this is for a few words of status, never for a reply. Screen
 * readers get the words whole.
 */
export function Tide({
  children,
  className,
}: {
  children: string;
  className?: string;
}): React.ReactElement {
  return (
    <span className={cn("stream-tide", className)}>
      <span className="sr-only">{children}</span>
      <span aria-hidden>
        {Array.from(children).map((letter, at) => (
          <span
            key={at}
            className="stream-tide-letter"
            style={{ "--tide-at": at } as React.CSSProperties}
          >
            {letter}
          </span>
        ))}
      </span>
    </span>
  );
}

/**
 * Time since `since`, as a clock ("0:12"). It writes its own text once a
 * second, so the chat around it does not re-render.
 */
export function RunningClock({
  since,
  className,
}: {
  since: string;
  className?: string;
}): React.ReactElement {
  const node = useRef<HTMLSpanElement>(null);
  const start = Date.parse(since);
  useEffect(() => {
    const write = (): void => {
      const text = clockText(Date.now() - start);
      if (node.current && node.current.textContent !== text) {
        node.current.textContent = text;
      }
    };
    write();
    const timer = window.setInterval(write, 1000);
    return () => window.clearInterval(timer);
  }, [start]);
  return (
    <span ref={node} className={cn("tabular-nums", className)}>
      {clockText(Date.now() - start)}
    </span>
  );
}

/** The agent's mark while it works: breathing, and Claude's star turning. */
function LivingMark({
  agentId,
}: {
  agentId: LogoId | null;
}): React.ReactElement {
  return (
    <span aria-hidden className="grid size-5 flex-none place-items-center">
      <span className="stream-breathe grid place-items-center">
        <span
          className={cn(
            "grid place-items-center",
            agentId === "claude" && "stream-turn",
          )}
        >
          {agentId ? (
            <AgentLogo id={agentId} size={16} />
          ) : (
            <HarbourMark className="size-3.5 text-text-secondary" />
          )}
        </span>
      </span>
    </span>
  );
}

export function Thinking({
  agent,
  agentId,
  label,
  since,
}: {
  agent: string;
  agentId: LogoId | null;
  /** What it is doing now: "Thinking", "Running npm test". */
  label: string;
  /** When the work started, for the clock; no clock without it. */
  since: string | null;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  return (
    <div
      role="status"
      aria-label={`${agent} is working: ${label}`}
      className="flex h-6 min-w-0 items-center gap-2 text-xs leading-5"
    >
      <LivingMark agentId={agentId} />
      <span className="relative flex min-w-0 items-center overflow-hidden">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span
            key={label}
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: -6 }}
            transition={reduced ? CROSSFADE : LABEL}
            className="block min-w-0 truncate font-medium text-text-primary"
          >
            <Tide>{label}</Tide>
          </motion.span>
        </AnimatePresence>
      </span>
      {since && (
        <RunningClock
          since={since}
          className="flex-none text-xs text-text-tertiary/70"
        />
      )}
    </div>
  );
}
