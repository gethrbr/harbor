/**
 * What a screen reader hears from a chat without reading it all again: one
 * polite line when the agent finishes or stops, when Harbor learns something
 * in the chat, when Harbor sends a command back, and when one of the
 * agent's subagents finishes ("Explore finished"). The reply's words are
 * not announced as they stream (a word at a time is noise); the finished
 * answer is there to read in the chat.
 */
import { useEffect, useRef, useState } from "react";

import type { ChatLine, ThreadSubagentStatus } from "./model";
import { subagentKind } from "./subagents-block";
import type { LiveRun } from "./use-thread-run";

/** How many lines of each announced kind the chat holds. */
function countsOf(lines: readonly ChatLine[]): {
  learned: number;
  sentBack: number;
} {
  let learned = 0;
  let sentBack = 0;
  for (const line of lines) {
    if (line.kind === "learned") learned += 1;
    else if (line.kind === "sent-back") sentBack += 1;
  }
  return { learned, sentBack };
}

/** The line to announce for a change, or null when there is nothing new. */
export function announcement(
  before: { running: boolean; learned: number; sentBack: number },
  now: {
    running: boolean;
    error: string | null;
    learned: number;
    sentBack: number;
  },
  agent: string,
): string | null {
  if (now.sentBack > before.sentBack) {
    return "Harbor sent a command back to the agent.";
  }
  if (now.learned > before.learned) return "Harbor learned from this chat.";
  if (before.running && !now.running) {
    return now.error
      ? `${agent} stopped: ${now.error}`
      : `${agent} finished answering.`;
  }
  return null;
}

/** Each subagent in the chat: its status, and the word a person knows it by. */
function subagentsOf(
  lines: readonly ChatLine[],
): Map<string, { status: ThreadSubagentStatus; label: string }> {
  const found = new Map<
    string,
    { status: ThreadSubagentStatus; label: string }
  >();
  for (const line of lines) {
    if (line.kind !== "agents") continue;
    for (const agent of line.agents) {
      found.set(agent.id, { status: agent.status, label: subagentKind(agent) });
    }
  }
  return found;
}

const ENDED_WORDS: Record<Exclude<ThreadSubagentStatus, "running">, string> = {
  done: "finished",
  failed: "failed",
  stopped: "stopped",
};

/** "Explore finished", for each subagent that was running and no longer is; null when none. */
export function subagentAnnouncement(
  before: ReadonlyMap<string, { status: ThreadSubagentStatus }>,
  now: ReadonlyMap<string, { status: ThreadSubagentStatus; label: string }>,
): string | null {
  const ended: string[] = [];
  for (const [id, agent] of now) {
    if (before.get(id)?.status !== "running" || agent.status === "running") {
      continue;
    }
    ended.push(`${agent.label} ${ENDED_WORDS[agent.status]}`);
  }
  return ended.length > 0 ? `${ended.join(". ")}.` : null;
}

export function ChatAnnouncer({
  lines,
  live,
  agent,
}: {
  lines: readonly ChatLine[];
  live: LiveRun | null | undefined;
  /** The agent's name, as the chat shows it. */
  agent: string;
}): React.ReactElement {
  const [said, setSaid] = useState("");
  const counts = countsOf(lines);
  const running = live?.running ?? false;
  const error = live?.error ?? null;
  // What the chat held when last looked at; the first look announces nothing.
  const last = useRef({ running, ...counts });
  const { learned, sentBack } = counts;
  // The subagents when last looked at; the first look announces nothing.
  const lastAgents = useRef(subagentsOf(lines));

  useEffect(() => {
    const line = announcement(
      last.current,
      { running, error, learned, sentBack },
      agent,
    );
    last.current = { running, learned, sentBack };
    if (line) setSaid(line);
  }, [running, error, learned, sentBack, agent]);

  useEffect(() => {
    const now = subagentsOf(lines);
    const line = subagentAnnouncement(lastAgents.current, now);
    lastAgents.current = now;
    if (line) setSaid(line);
  }, [lines]);

  return (
    <p role="status" aria-live="polite" className="sr-only">
      {said}
    </p>
  );
}
