/**
 * Harbor's handoffs, drawn on the Threads page (`handoffs.ts` has the rules):
 *
 * - in the chat, a quiet card where a handoff was left or picked up, with
 *   what became of it, the other chat as a link, and Withdraw on an open one;
 * - "Hand off" in the chat's header: pick the agent that carries on;
 * - on New chat, the handoffs waiting in the folder's project, each with Pick up;
 * - in the side panel's Thread section, "Handed off to" and "Picked up from".
 */
import { useMemo } from "react";

import { ArrowRightLeft } from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { HarbourMark, KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  type HandoffRow,
  useCancelHandoff,
  useHandoffs,
} from "@/lib/api/handoffs";
import { cn } from "@/lib/utils";

import { type HandoffMark, projectName } from "./handoffs";
import { ROW } from "./memory-card";
import {
  agentIdOf,
  agentName,
  type AgentCatalogEntry,
  isWritableAgent,
} from "./model";
import { useAgentCatalog } from "./model-picker";
import { OPEN_THREAD_EVENT } from "./run-notice";

const NONE: HandoffRow[] = [];

/** Your handoffs and the ones handed to you, as the Handoffs page reads them. */
export function useHandoffRows(): {
  mine: readonly HandoffRow[];
  toMe: readonly HandoffRow[];
  all: readonly HandoffRow[];
} {
  const mine = useHandoffs("mine").data ?? NONE;
  const toMe = useHandoffs("to-me").data ?? NONE;
  // One array while the lists stand still: the chat redraws only when they change.
  const all = useMemo(() => [...mine, ...toMe], [mine, toMe]);
  return { mine, toMe, all };
}

/** Open another chat on this page. */
export function openThreadById(id: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_THREAD_EVENT, { detail: id }));
}

const LINK = cn(
  "rounded-sm text-text-secondary underline-offset-2 hover:text-text-primary hover:underline",
  KM_FOCUS,
);

function ChatLink({
  id,
  vendor,
  fallback,
}: {
  id: string | null;
  vendor: string | null;
  fallback: string;
}): React.ReactElement {
  const name = vendor ? agentName(vendor) : fallback;
  if (!id) return <span className="text-text-secondary">{name}</span>;
  return (
    <button
      type="button"
      onClick={() => openThreadById(id)}
      title={`Open ${name}'s chat`}
      className={LINK}
    >
      {name}&apos;s chat
    </button>
  );
}

/** What became of a handoff this chat left, in one short sentence after the state. */
function leftState(mark: HandoffMark): React.ReactNode {
  const { handoff } = mark;
  if (mark.state === "picked") {
    return (
      <>
        Picked up in{" "}
        <ChatLink
          id={mark.otherId}
          vendor={mark.otherVendor}
          fallback="another chat"
        />
      </>
    );
  }
  if (mark.state === "withdrawn") return "Withdrawn. No chat will pick it up.";
  if (mark.state === "expired") return "Expired. Nobody picked it up.";
  const who = handoff.to
    ? `Waiting for ${handoff.to.name}`
    : `Waiting for your next chat in ${projectName(handoff.repo)}`;
  return `${who}. Any agent can pick it up.`;
}

const CARD =
  "flex items-start gap-2.5 rounded-xl border border-border bg-card px-3.5 py-2.5";

const STATE_WORD: Record<HandoffMark["state"], string> = {
  open: "Open",
  picked: "Picked up",
  withdrawn: "Withdrawn",
  expired: "Expired",
};

/** "Harbor handoff" in the chat, where it was left or picked up. */
export function ChatHandoff({
  mark,
}: {
  mark: HandoffMark;
}): React.ReactElement {
  const withdraw = useCancelHandoff();
  const { handoff } = mark;
  const left = mark.role === "left";
  return (
    <div className="py-1.5">
      <div
        data-handoff={handoff.id}
        className={cn(
          CARD,
          (mark.state === "withdrawn" || mark.state === "expired") &&
            "opacity-60",
        )}
      >
        <span
          aria-hidden
          className="mt-px grid size-5 flex-none place-items-center rounded-md bg-neutral-200 ring-1 ring-inset ring-border"
        >
          <HarbourMark className="size-3 text-text-primary" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs leading-5 text-text-tertiary">
            <span className="font-medium text-text-primary">
              {left ? "Harbor handoff" : "Picked up a handoff"}
            </span>
            {left && (
              <>
                {" · "}
                <span
                  className={cn(
                    mark.state === "open" && "text-status-warning",
                    mark.state === "picked" && "text-status-success",
                  )}
                >
                  {STATE_WORD[mark.state]}
                </span>
              </>
            )}
          </p>
          <p dir="auto" className="text-sm leading-5 text-text-primary">
            {handoff.goal}
          </p>
          <p className="mt-0.5 text-xs leading-5 text-text-tertiary">
            {left ? (
              leftState(mark)
            ) : (
              <>
                Left by{" "}
                <ChatLink
                  id={mark.otherId}
                  vendor={mark.otherVendor}
                  fallback="another chat"
                />
                {handoff.to && handoff.from.name
                  ? `, handed over by ${handoff.from.name}`
                  : ""}
                . This chat carries on from its note.
              </>
            )}
          </p>
        </div>
        {left && mark.state === "open" && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={withdraw.isPending}
            onClick={() => withdraw.mutate(handoff.id)}
            title="Take it back so no chat picks it up"
            className="-my-0.5 h-7 flex-none px-2 text-xs text-text-secondary"
          >
            {withdraw.isPending ? "Withdrawing" : "Withdraw"}
          </Button>
        )}
      </div>
    </div>
  );
}

/** The agents a handoff can go to: the six Harbor writes to, installed here. */
export function handOffAgents(
  catalog: readonly AgentCatalogEntry[],
): AgentCatalogEntry[] {
  return catalog.filter(
    (entry) => entry.installed && isWritableAgent(entry.vendor),
  );
}

/**
 * "Hand off" in the chat's header: pick the agent that carries on. The chat's
 * agent writes its handoff note first; then a new chat on the picked agent
 * picks it up in the same folder.
 */
export function HandOffButton({
  disabledReason,
  busy,
  onHandOff,
}: {
  /** Why no handoff can start from here, or null. */
  disabledReason: string | null;
  /** A handoff from this chat is under way. */
  busy: boolean;
  onHandOff: (vendor: string) => void;
}): React.ReactElement {
  const agents = handOffAgents(useAgentCatalog());
  const disabled = disabledReason !== null || busy || agents.length === 0;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          disabled={disabled}
          aria-label={busy ? "Handing off" : "Hand off"}
          title={
            busy
              ? "Handing off: the agent is writing its note"
              : (disabledReason ??
                "Hand this work to another agent, with a note it carries on from")
          }
          // An icon like the header's other buttons (founder, 12-14); the
          // words are its name and its hover.
          className={cn(
            "size-6 flex-none rounded-md text-text-tertiary hover:text-text-primary [&_svg]:size-3.5",
            KM_FOCUS,
          )}
        >
          <ArrowRightLeft
            aria-hidden
            className={cn(busy && "motion-safe:animate-pulse")}
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[220px]">
        <DropdownMenuLabel className="text-2xs font-normal text-text-tertiary">
          Carry on in
        </DropdownMenuLabel>
        {agents.map((entry) => {
          const id = agentIdOf(entry.vendor);
          return (
            <DropdownMenuItem
              key={entry.vendor}
              onSelect={() => onHandOff(entry.vendor)}
              className="gap-2 text-xs"
            >
              {id && <AgentLogo id={id} size={14} />}
              {entry.name || agentName(entry.vendor)}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ago(at: string, now: Date): string {
  const minutes = Math.round((now.getTime() - Date.parse(at)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** On New chat: the handoffs waiting in the folder's project, each with Pick up. */
export function WaitingHandoffs({
  rows,
  agent,
  disabled,
  onPickUp,
  now = new Date(),
}: {
  rows: readonly HandoffRow[];
  /** The agent the box starts, as the person reads it. */
  agent: string;
  disabled: boolean;
  onPickUp: (row: HandoffRow) => void;
  now?: Date;
}): React.ReactElement | null {
  if (rows.length === 0) return null;
  return (
    <section
      aria-label="Handoffs waiting here"
      className="mb-5 flex flex-col gap-1.5 px-4"
    >
      <h4 className="text-xs font-medium text-text-secondary">
        Waiting to be picked up
      </h4>
      <ul className="flex flex-col">
        {rows.map((row) => {
          const from = row.to
            ? `from ${row.from.name}`
            : row.vendor
              ? `from ${agentName(row.vendor)}`
              : "from an earlier chat";
          return (
            <li key={row.id} className={cn(ROW, "hover:bg-sidebar-accent/60")}>
              <ArrowRightLeft
                aria-hidden
                className="size-3.5 flex-none text-text-tertiary"
              />
              <span
                dir="auto"
                title={row.goal}
                className="min-w-0 flex-1 truncate text-xs text-text-primary"
              >
                {row.goal}
              </span>
              <span className="flex-none text-2xs text-text-tertiary">
                {from}, {ago(row.createdAt, now)}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                onClick={() => onPickUp(row)}
                title={`Start this chat with ${agent}, carrying on from this handoff`}
                className="h-6 flex-none px-2 text-xs text-text-secondary"
              >
                Pick up
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** "Handed off to" and "Picked up from" in the side panel's Thread section. */
export function HandoffRows({
  marks,
}: {
  marks: readonly HandoffMark[];
}): React.ReactElement | null {
  if (marks.length === 0) return null;
  return (
    <>
      {marks.map((mark) => {
        const left = mark.role === "left";
        const label = left ? "Handed off to" : "Picked up from";
        const name = mark.otherVendor
          ? agentName(mark.otherVendor)
          : left
            ? mark.state === "open"
              ? "Waiting"
              : mark.state === "picked"
                ? "Another chat"
                : mark.state === "withdrawn"
                  ? "Withdrawn"
                  : "Expired"
            : "Another chat";
        const id = mark.otherVendor ? agentIdOf(mark.otherVendor) : null;
        return (
          <li
            key={`${mark.role} ${mark.handoff.id}`}
            title={mark.handoff.goal}
            className={cn(ROW, "items-start py-1.5 text-xs leading-5")}
          >
            <span className="w-20 flex-none font-medium text-text-tertiary">
              {label}
            </span>
            <span className="flex min-w-0 flex-1 items-center gap-2 font-medium text-text-secondary">
              {id && <AgentLogo id={id} size={14} />}
              {mark.otherId ? (
                <button
                  type="button"
                  onClick={() => openThreadById(mark.otherId as string)}
                  className={cn(LINK, "truncate")}
                >
                  {name}
                </button>
              ) : (
                <span className="truncate">{name}</span>
              )}
            </span>
          </li>
        );
      })}
    </>
  );
}
