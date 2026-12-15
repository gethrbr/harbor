/**
 * The limit relay in the chat: the warning at 90% (once per chat), the offer
 * to move the chat when its agent ran out ("Ask me first"), what shows when no
 * other agent can take it, and, where the chat moved, the line saying the
 * limit was hit with the card saying who took over and what was carried.
 * Before another agent, the same agent's other account takes the chat: the
 * offer and the line for that are here too.
 *
 * Grey like the plan card; one white button for the way on.
 */
import { createContext, useContext, useState } from "react";

import { ChevronDown } from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { ChatEvent } from "./chat-parts";
import {
  type AccountMove,
  accountMoveLine,
  carriedRows,
  clockOf,
  limitHitLine,
  percentOf,
  type RelayFrom,
} from "./limit-relay";
import { useLivePlan } from "./live-plan";
import { agentIdOf, agentName, type PlanLimit, type RunLimit } from "./model";
import type { CarriedSummary, SwitchedMessage } from "./switches";

const CARD = "mt-4 rounded-3xl border border-border bg-muted/50";

const BUTTON = cn(
  "inline-flex h-7 select-none items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium outline-none transition-[background-color,transform] duration-press motion-safe:active:scale-[0.97]",
  KM_FOCUS,
);
const PRIMARY = cn(
  BUTTON,
  "bg-text-primary text-background hover:bg-text-primary/90",
);
const GHOST = cn(
  BUTTON,
  "text-text-secondary hover:bg-text-primary/[0.06] hover:text-text-primary",
);

function CardHead({
  vendor,
  children,
}: {
  vendor?: string;
  children: React.ReactNode;
}): React.ReactElement {
  const id = vendor ? agentIdOf(vendor) : null;
  return (
    <header className="flex items-center gap-2 px-3.5 pt-3">
      {id && <AgentLogo id={id} size={14} />}
      <h3 className="text-xs font-medium text-text-primary">{children}</h3>
    </header>
  );
}

function CardText({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <p className="px-3.5 pt-1 text-xs leading-5 text-text-secondary">
      {children}
    </p>
  );
}

function CardButtons({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-3 pb-3 pt-3">
      {children}
    </div>
  );
}

/** "Claude Code has about 10% left until 4:40 PM". */
export function warningTitle(vendor: string, limit: PlanLimit): string {
  const left = Math.max(1, 100 - percentOf(limit));
  const until = limit.resetsAt ? ` until ${clockOf(limit.resetsAt)}` : "";
  return `${agentName(vendor)} has about ${left}% left${until}`;
}

/** At 90% of the open agent's fullest window, once per chat. */
export function LimitWarningCard({
  vendor,
  limit,
  next,
  nextName,
  onKeep,
  onMove,
}: {
  vendor: string;
  limit: PlanLimit;
  /** The agent that would take the chat over, or null when none can. */
  next: string | null;
  /** Who takes it in words, when not the agent's name ("your other Claude Code account (Work)"). */
  nextName?: string;
  onKeep: () => void;
  onMove: () => void;
}): React.ReactElement {
  const who = next ? (nextName ?? agentName(next)) : null;
  return (
    <section aria-label="Usage limit close" className={CARD}>
      <CardHead>{warningTitle(vendor, limit)}</CardHead>
      <CardText>
        {who
          ? `If it runs out mid-step, ${who} picks this chat up where it stopped.`
          : "If it runs out mid-step, no other agent in your order can pick this chat up. Install one, or change the order in Settings, Chats."}
      </CardText>
      <CardButtons>
        <button type="button" onClick={onKeep} className={PRIMARY}>
          Keep going
        </button>
        {next && (
          <button
            type="button"
            onClick={onMove}
            title={`Move this chat to ${who ?? agentName(next)} now, with the chat and your rules`}
            className={GHOST}
          >
            Move it now
          </button>
        )}
      </CardButtons>
    </section>
  );
}

/** "Claude Code hit its 5-hour limit". */
function hitTitle(limit: RunLimit): string {
  const window = (limit.label ?? "usage limit").replace(/^Weekly/, "weekly");
  return `${agentName(limit.vendor)} hit its ${window}`;
}

/** "It resets at 4:40 PM." or nothing when the reset is not known. */
function resetWords(limit: RunLimit): string {
  return limit.resetsAt ? ` It resets at ${clockOf(limit.resetsAt)}.` : "";
}

/** The run ran out and the person said to ask first: one click moves it. */
export function RelayOfferCard({
  limit,
  next,
  onContinue,
}: {
  limit: RunLimit;
  next: string;
  onContinue: () => void;
}): React.ReactElement {
  return (
    <section aria-label="Agent ran out" className={CARD}>
      <CardHead vendor={limit.vendor}>{hitTitle(limit)}</CardHead>
      <CardText>
        It stopped mid-step because its plan&apos;s usage ran out.
        {resetWords(limit)} {agentName(next)} is next in your order and can pick
        this chat up where it stopped, with the chat and your rules.
      </CardText>
      <CardButtons>
        <button type="button" onClick={onContinue} className={PRIMARY}>
          Continue in {agentName(next)}
        </button>
      </CardButtons>
    </section>
  );
}

/**
 * The account the chat ran on is out and the person said to ask first: the
 * same agent's other account carries on in the same chat, one click.
 */
export function AccountOfferCard({
  limit,
  from,
  to,
  onContinue,
}: {
  limit: RunLimit;
  /** The account that ran out, by name. */
  from: string;
  /** The account with usage left, by name. */
  to: string;
  onContinue: () => void;
}): React.ReactElement {
  const window = (limit.label ?? "usage limit").replace(/^Weekly/, "weekly");
  return (
    <section aria-label="Account ran out" className={CARD}>
      <CardHead vendor={limit.vendor}>
        {agentName(limit.vendor)} ({from}) hit its {window}
      </CardHead>
      <CardText>
        It stopped mid-step because this account&apos;s usage ran out.
        {resetWords(limit)} Your other {agentName(limit.vendor)} account ({to})
        has usage left and can carry on in this same chat.
      </CardText>
      <CardButtons>
        <button type="button" onClick={onContinue} className={PRIMARY}>
          Continue on {to}
        </button>
      </CardButtons>
    </section>
  );
}

/** Where a chat moved to the same agent's other account: one quiet line. */
export function AccountMoveEvent({
  move,
  at,
}: {
  move: AccountMove;
  at: string | null;
}): React.ReactElement {
  return <ChatEvent>{accountMoveLine(move, at)}</ChatEvent>;
}

/** The run ran out and no other agent can take the chat. */
export function NoRelayCard({
  limit,
  onSettings,
}: {
  limit: RunLimit;
  onSettings: () => void;
}): React.ReactElement {
  const back = limit.resetsAt
    ? `Send again after ${clockOf(limit.resetsAt)} to carry on here`
    : "Send again once it resets to carry on here";
  return (
    <section aria-label="Agent ran out" className={CARD}>
      <CardHead vendor={limit.vendor}>{hitTitle(limit)}</CardHead>
      <CardText>
        It stopped mid-step because its plan&apos;s usage ran out.
        {resetWords(limit)} No other agent in your order is installed and has
        usage left, so Harbor could not move the chat. {back}, or install
        another agent and add it to your order.
      </CardText>
      <CardButtons>
        <button type="button" onClick={onSettings} className={GHOST}>
          Change order
        </button>
      </CardButtons>
    </section>
  );
}

/** What the page lets a relay card do: go back to the agent that ran out. */
export interface RelayBack {
  /** The agent the chat is on now. */
  current: string | null;
  back: (vendor: string) => void;
}

export const RelayBackContext = createContext<RelayBack | null>(null);

/** When the agent that ran out has usage again: its out window's reset, if not passed. */
function backAt(limits: readonly PlanLimit[] | undefined): string | null {
  const out = (limits ?? []).find(
    (limit) =>
      limit.usedPercent >= 100 &&
      limit.resetsAt !== null &&
      Date.parse(limit.resetsAt) > Date.now(),
  );
  return out?.resetsAt ?? null;
}

function BackButton({ vendor }: { vendor: string }): React.ReactElement | null {
  const relay = useContext(RelayBackContext);
  const plan = useLivePlan(vendor);
  if (!relay || relay.current === vendor) return null;
  const at = backAt(plan?.limits);
  const name = agentName(vendor);
  return (
    <button
      type="button"
      onClick={() => relay.back(vendor)}
      title={
        at
          ? `${name} has usage again at ${clockOf(at)}. Your next message goes back to it.`
          : `Your next message goes back to ${name}.`
      }
      className={GHOST}
    >
      {at ? `Back to ${name} at ${clockOf(at)}` : `Back to ${name}`}
    </button>
  );
}

/**
 * Where a chat moved because its agent ran out: the line saying so, then who
 * took over, what Harbor carried, the exact text it sent, and the way back.
 */
export function RelayTakeover({
  from,
  agent,
  vendor,
  at,
  switched,
  summary,
}: {
  from: RelayFrom;
  /** The agent that took over, as the chat names it. */
  agent: string;
  vendor: string | null;
  /** When the relay was sent. */
  at: string | null;
  switched: SwitchedMessage;
  summary: CarriedSummary;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const rows = carriedRows(switched, summary);
  return (
    <div data-relay-card>
      <ChatEvent>{limitHitLine(from, at)}</ChatEvent>
      <section aria-label={`${agent} took over`} className={cn(CARD, "mt-1")}>
        <CardHead vendor={vendor ?? undefined}>
          {from.early ? `${agent} took over` : `${agent} took over, mid-step`}
        </CardHead>
        <CardText>
          Next in your order. It carries on from the same step.
        </CardText>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 px-3.5 pt-2 text-xs leading-5">
          {rows.map((row) => (
            <div key={row.label} className="contents">
              <dt className="text-text-tertiary">{row.label}</dt>
              <dd className="min-w-0 break-words text-text-secondary">
                {row.value}
              </dd>
            </div>
          ))}
        </dl>
        <CardButtons>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((was) => !was)}
            className={PRIMARY}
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
          <BackButton vendor={from.vendor} />
        </CardButtons>
        {open && (
          <pre
            aria-label="What Harbor sent"
            className="quiet-scrollbar mx-3.5 mb-3 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-card px-3 py-2 font-mono text-2xs leading-4 text-text-secondary"
          >
            {summary.sent}
          </pre>
        )}
      </section>
    </div>
  );
}
