/**
 * The right of Threads, the way Linear shows an issue's properties: plain
 * groups, a quiet label over each. Memory is the first group, because what
 * Harbor gave the agent is the point of the page; the thread's own facts
 * (agent, project, branch) come under it.
 */
import { AgentLogo } from "@/components/km/agent-logo";
import { dayLabel, timeLabel } from "@/components/km/model";
import { cn } from "@/lib/utils";

import { agentIdOf, agentName, type AgentThread, sentAnything } from "./model";

function Group({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <section className="flex flex-col">
      <h3 className="px-2 pb-1.5 text-[13px] font-medium text-text-tertiary">
        {title}
      </h3>
      {children}
    </section>
  );
}

function Row({
  label,
  value,
}: {
  label: React.ReactNode;
  value?: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="flex h-8 items-center gap-2 rounded-md px-2 text-[13px] font-medium text-text-secondary">
      <span className="flex min-w-0 flex-1 items-center gap-2 truncate">
        {label}
      </span>
      {value !== undefined && (
        <span className="flex-none tabular-nums text-text-tertiary">
          {value}
        </span>
      )}
    </div>
  );
}

export function MemoryCard({
  thread,
  className,
}: {
  thread: AgentThread;
  className?: string;
}): React.ReactElement {
  const { delivery } = thread;
  const agentId = agentIdOf(thread.vendor);
  return (
    <aside
      aria-label="Memory in this thread"
      className={cn(
        "flex min-h-0 flex-col gap-6 overflow-y-auto px-3 py-6",
        className,
      )}
    >
      <Group title="Memory">
        {sentAnything(delivery) ? (
          <>
            <Row
              label="Rules with the first prompt"
              value={delivery.start > 0 ? "Sent" : "None"}
            />
            <Row label="Updates as the work moved" value={delivery.updates} />
            <Row
              label="Sent again after compaction"
              value={delivery.afterCompact}
            />
            <Row label="Prompts with nothing new" value={delivery.nothingNew} />
          </>
        ) : (
          <p className="px-2 text-[13px] leading-5 text-text-tertiary">
            Harbor sent nothing in this chat. It had no rules for this project
            yet, or it is not on in {agentName(thread.vendor)}.
          </p>
        )}
      </Group>
      <Group title="Thread">
        <Row
          label={
            <>
              {agentId && <AgentLogo id={agentId} size={14} />}
              {agentName(thread.vendor)}
            </>
          }
        />
        {thread.repo && <Row label={thread.repo} />}
        {thread.branch && (
          <Row
            label={
              <span className="truncate font-mono text-xs font-normal">
                {thread.branch}
              </span>
            }
          />
        )}
        <Row
          label={
            <span className="font-normal text-text-tertiary">
              {dayLabel(thread.at, new Date())}, {timeLabel(thread.at)}
            </span>
          }
        />
      </Group>
    </aside>
  );
}
