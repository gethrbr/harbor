/**
 * The chat's "Harbor gave Codex 3 rules" rows: one quiet line at each send,
 * with the agent's logo, that opens to the rules that went to the agent at
 * that moment, each with why it was sent and its menu (`rule-menu.tsx`), so a
 * rule can be opened, edited, disputed or turned off right where it was sent.
 * Read from the same list as the Memory panel's "Rules it got"
 * (`useSessionRules`), so it asks nothing more.
 *
 * When a rule learned with another agent reaches this chat, the row says so
 * ("Learned in Claude Code on Dec 9"): the moment that shows Harbor carried a
 * correction from one agent to another. It settles once, critically damped,
 * and is a plain fade under reduced motion.
 *
 * A rule belongs to the newest send at or before the time Harbor first sent it
 * to that send's session (a few seconds of slack, since the line's time and
 * the record's are written apart). A chat that moved agents has one session
 * per agent, and each got the rule, so each agent's first send lists it. A
 * line after compaction sends the same rules again, so it lists only the ones
 * that were new then.
 */
import { useMemo, useState } from "react";

import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { ArrowRight, ChevronDown } from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { spring } from "@/components/km/first-open/motion";
import { AGENTS } from "@/components/km/model";
import { KM_FOCUS } from "@/components/km/parts";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { type SessionRule, useSessionRules } from "@/lib/api/session-rules";
import { cn } from "@/lib/utils";

import { CROSSFADE, MESSAGE } from "./chat-motion";
import { ChatEvent } from "./chat-parts";
import { Mark } from "./memory-lines";
import {
  type Carried,
  carriedFrom,
  carriedWords,
  whySent,
} from "./memory-reach";
import { agentIdOf, type ThreadEvent } from "./model";
import { ROW, ROW_HOVER } from "./panel-frame";
import { RuleMenu } from "./rule-menu";
import { useChatSessions } from "./rules-it-got";
import { groupOf, type SwitchGroup, useSwitchGroups } from "./switches";
import { useOpenChat, useSessionAgents } from "./use-session-agents";

/** How far a rule's first send may run ahead of the line it belongs to. */
const SLACK_MS = 5_000;

/** The carried mark's settle: critically damped, a touch slower than a message. */
const CARRY = spring(0.42);

/** What the chat's lines need to know: which chat, and when Harbor sent rules in it. */
export interface SentRulesScope {
  threadId: string;
  /** Each "sent" line's time, ISO. */
  sends: readonly string[];
  /** The chat's own agent, for a send whose rules do not say which session got them. */
  vendor?: string;
}

function time(at: string): number {
  return Date.parse(at) || 0;
}

/**
 * The session a send at `at` went to: the agent the chat was on then, the
 * newest stretch that began at or before it. Null for a chat that never moved.
 */
export function sessionAt(
  group: SwitchGroup | null,
  at: string,
): string | null {
  if (!group) return null;
  const mine = time(at);
  let found = group.segments[0]?.sessionId ?? null;
  for (const segment of group.segments) {
    // The first agent's stretch has no start: it runs from the beginning.
    if (segment.at === "" || time(segment.at) <= mine) {
      found = segment.sessionId;
    }
  }
  return found;
}

/** When the session got the rule first; the chat's first time when unknown. */
function firstSentTo(rule: SessionRule, session: string | null): string | null {
  const bySession = rule.firstSentAtBySession;
  // An older server, or a send whose session is unknown: the chat's first time.
  if (!session || !bySession) return rule.firstSentAt;
  return bySession[session] ?? null;
}

/**
 * The rules first sent at the send at `at`, of the chat's sends, to the
 * session that send went to (`session`; null when the chat has one).
 * Pure, for its test.
 */
export function rulesSentAt(
  rules: readonly SessionRule[],
  sends: readonly string[],
  at: string,
  session: string | null = null,
): SessionRule[] {
  const times = [...new Set(sends.map(time))].sort((a, b) => a - b);
  const mine = time(at);
  if (!times.includes(mine)) return [];
  return rules.filter((rule) => {
    const sentAt = firstSentTo(rule, session);
    // This session never got it: it belongs to another agent's sends.
    if (sentAt === null) return false;
    const first = time(sentAt) + SLACK_MS;
    // The newest send at or before it; before every send, the first one.
    const owner = times.filter((t) => t <= first).pop() ?? times[0];
    return owner === mine;
  });
}

/** "3 rules", "1 rule". */
function rulesWord(count: number): string {
  return count === 1 ? "1 rule" : `${count.toLocaleString("en-US")} rules`;
}

/** What the row says after the count, by the kind of send. */
function sendTail(kind: ThreadEvent["kind"] | undefined): string {
  if (kind === "update") return "as the work moved";
  if (kind === "afterCompact") return "again after compaction";
  return "";
}

/**
 * The agent a send went to: its own session's, else the session its rules
 * name, else the chat's own.
 */
export function sendAgent(
  rules: readonly SessionRule[],
  agentOf: ReadonlyMap<string, AgentId>,
  vendor: string | undefined,
  session: string | null = null,
): AgentId | null {
  const own = session ? agentOf.get(session) : undefined;
  if (own) return own;
  for (const rule of rules) {
    for (const session of rule.sessions ?? []) {
      const agent = agentOf.get(session);
      if (agent) return agent;
    }
  }
  return vendor ? agentIdOf(vendor) : null;
}

/** The sent line with its rules, folded until clicked. */
export function SentRulesLine({
  at,
  scope,
  kind,
  children,
}: {
  at: string | null;
  /** The chat it is in; without one (no chat to ask about) it is the plain line. */
  scope?: SentRulesScope;
  /** Which send it is: the first prompt, an update, or after compaction. */
  kind?: ThreadEvent["kind"];
  /** The plain line, shown while the rules are unknown or there are none. */
  children: React.ReactNode;
}): React.ReactElement {
  if (!scope || !at) return <ChatEvent>{children}</ChatEvent>;
  return (
    <SentRulesList scope={scope} at={at} kind={kind}>
      {children}
    </SentRulesList>
  );
}

/** One send, read: its rules, the agent that got them, and where each was learned. */
interface ReadSend {
  rules: SessionRule[];
  agent: AgentId | null;
  /** Parallel to `rules`. */
  carried: (Carried | null)[];
}

/** The send at `at` of a chat whose sessions are `sessions`. Pure, for its test. */
export function readSend(
  allRules: readonly SessionRule[],
  scope: Pick<SentRulesScope, "sends" | "vendor">,
  at: string,
  group: SwitchGroup | null,
  sessions: readonly string[],
  agentOf: ReadonlyMap<string, AgentId>,
): ReadSend {
  const session = sessionAt(group, at);
  const rules = rulesSentAt(allRules, scope.sends, at, session);
  if (rules.length === 0) return { rules, agent: null, carried: [] };
  const agent = sendAgent(rules, agentOf, scope.vendor, session);
  // A send to one agent of a chat that moved: a rule learned with the
  // chat's other agent is carried to this one, so it gets the mark too.
  const here = { sessions: session ? [session] : sessions, agent };
  const carried = rules.map((rule) =>
    carriedFrom(rule.learnedIn, here, agentOf),
  );
  return { rules, agent, carried };
}

/**
 * The time of the chat's first send that carried a rule learned with another
 * agent, or null when none did. Only that send shows the carried mark: most of
 * a person's rules were learned with one agent, so in a chat with any other
 * every send carried one, and the mark on each row said nothing (Roei,
 * 2026-12-16). The later sends still say where each rule came from, opened.
 */
export function firstCarry(
  allRules: readonly SessionRule[],
  scope: Pick<SentRulesScope, "sends" | "vendor">,
  group: SwitchGroup | null,
  sessions: readonly string[],
  agentOf: ReadonlyMap<string, AgentId>,
): number | null {
  const times = [...new Set(scope.sends)].sort((a, b) => time(a) - time(b));
  for (const at of times) {
    const { carried } = readSend(allRules, scope, at, group, sessions, agentOf);
    if (carried.some((one) => one !== null && one.crossAgent)) return time(at);
  }
  return null;
}

function SentRulesList({
  scope,
  at,
  kind,
  children,
}: {
  scope: SentRulesScope;
  at: string;
  kind?: ThreadEvent["kind"];
  children: React.ReactNode;
}): React.ReactElement {
  const sessions = useChatSessions(scope.threadId);
  const { data } = useSessionRules(sessions);
  const agentOf = useSessionAgents();
  const groups = useSwitchGroups();
  const group = useMemo(
    () => groupOf(groups, scope.threadId),
    [groups, scope.threadId],
  );
  const send = useMemo(
    () =>
      data ? readSend(data.rules, scope, at, group, sessions, agentOf) : null,
    [data, scope, at, group, sessions, agentOf],
  );
  const carrySend = useMemo(
    () =>
      data ? firstCarry(data.rules, scope, group, sessions, agentOf) : null,
    [data, scope, group, sessions, agentOf],
  );
  if (!send || send.rules.length === 0) {
    return <ChatEvent>{children}</ChatEvent>;
  }
  return (
    <MemoryMoment
      rules={send.rules}
      agent={send.agent}
      tail={sendTail(kind)}
      carried={send.carried}
      markCarried={carrySend === time(at)}
    />
  );
}

/**
 * One send: "Harbor gave [logo] Codex 3 rules", and, when one was learned
 * with another agent, the carried mark. Opens to the rules, each with why it
 * went and where it was learned.
 */
export function MemoryMoment({
  rules,
  agent,
  tail = "",
  carried,
  markCarried = true,
}: {
  rules: readonly SessionRule[];
  /** The agent that got them; null when unknown. */
  agent: AgentId | null;
  /** "as the work moved", or nothing. */
  tail?: string;
  /** Where each rule was learned, parallel to `rules`. */
  carried: readonly (Carried | null)[];
  /** False keeps the carried mark off the row: an earlier send in the chat had it. */
  markCarried?: boolean;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const reduced = useReducedMotion() ?? false;
  const crossed = carried.filter(
    (one): one is Carried => one !== null && one.crossAgent,
  );
  const proof = markCarried ? crossed[0] : undefined;
  const name = agent ? AGENTS[agent].name : "the agent";
  return (
    // A fade, never a rise: it replaces the plain sent line in place when the
    // rules are read, often as a chat opens, and nothing in a chat that
    // opens may move.
    <motion.div
      initial={{ opacity: 0 }}
      whileInView={{ opacity: 1 }}
      viewport={{ once: true, amount: 0.6 }}
      transition={CROSSFADE}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
        className={cn(
          // The plain line's box (`ChatEvent`: 32px, mark at the edge, 12px
          // gap), so the swap moves nothing; the hover fill reaches past it.
          "group/moment -mx-3.5 flex w-[calc(100%+1.75rem)] min-w-0 items-center gap-3 rounded-lg px-3.5 py-1.5 text-left transition-colors duration-press hover:bg-accent [&>[aria-hidden]:first-child]:mt-0",
          KM_FOCUS,
        )}
      >
        <Mark />
        <span className="flex min-w-0 items-center gap-1.5 text-xs leading-5 text-text-tertiary">
          {/* The spaces between the parts are for the button's name; flex drops them on screen. */}
          <span className="flex-none font-medium text-text-primary">
            Harbor gave
          </span>{" "}
          {agent && <AgentLogo id={agent} size={14} />}
          <span className="flex-none text-text-secondary">{name}</span>{" "}
          <span className="flex-none">{rulesWord(rules.length)}</span>
          {tail && <span className="truncate"> {tail}</span>}
        </span>
        {proof && (
          <CarriedMark
            carried={proof}
            to={agent}
            more={crossed.length - 1}
            reduced={reduced}
          />
        )}
        <ChevronDown
          aria-hidden
          className={cn(
            "ml-auto size-3.5 flex-none text-text-tertiary opacity-0 transition-[opacity,transform] duration-fast group-hover/moment:opacity-100 group-focus-visible/moment:opacity-100",
            open && "rotate-180 opacity-100",
          )}
        />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="rules"
            initial={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }}
            animate={reduced ? { opacity: 1 } : { opacity: 1, height: "auto" }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }}
            transition={reduced ? CROSSFADE : MESSAGE}
            className="ml-11 mr-3.5 overflow-hidden"
          >
            <ul
              aria-label="Rules sent here"
              className="mb-1 mt-0.5 flex flex-col border-l border-border pl-3"
            >
              {rules.map((rule, at) => (
                <SentRuleRow
                  key={rule.atomId}
                  rule={rule}
                  carried={carried[at] ?? null}
                />
              ))}
            </ul>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

/**
 * The carried mark: the logo of the agent it was learned with, a short line,
 * and the logo of the agent that got it now, settling in order, once.
 */
function CarriedMark({
  carried,
  to,
  more,
  reduced,
}: {
  carried: Carried;
  to: AgentId | null;
  more: number;
  reduced: boolean;
}): React.ReactElement | null {
  const from = carried.from;
  if (!from) return null;
  const words = carriedWords(carried, (id) => AGENTS[id].name);
  const step = (delay: number) => (reduced ? CROSSFADE : { ...CARRY, delay });
  return (
    <motion.span
      initial="rest"
      whileInView="seen"
      viewport={{ once: true, amount: 1 }}
      title={more > 0 ? `${words}, and ${more} more from other agents` : words}
      className="flex min-w-0 items-center gap-1.5 rounded-md bg-muted px-1.5 py-0.5 text-2xs leading-4 text-text-secondary"
    >
      <span aria-hidden className="flex flex-none items-center">
        <motion.span
          className="inline-flex"
          variants={{
            rest: reduced ? { opacity: 0 } : { opacity: 0, x: -6 },
            seen: { opacity: 1, x: 0, transition: step(0.15) },
          }}
        >
          <AgentLogo id={from} size={14} className="size-3" />
        </motion.span>
        <motion.span
          className="mx-0.5 inline-flex text-text-tertiary"
          variants={{
            rest: reduced ? { opacity: 0 } : { opacity: 0, x: -3 },
            seen: { opacity: 1, x: 0, transition: step(0.3) },
          }}
        >
          <ArrowRight className="size-3" strokeWidth={1.75} />
        </motion.span>
        {to && (
          <motion.span
            className="inline-flex"
            variants={{
              rest: reduced ? { opacity: 0 } : { opacity: 0, scale: 0.8 },
              seen: { opacity: 1, scale: 1, transition: step(0.45) },
            }}
          >
            <AgentLogo id={to} size={14} className="size-3" />
          </motion.span>
        )}
      </span>
      <span className="truncate">{words}</span>
      {more > 0 && (
        <span className="flex-none text-text-tertiary">+{more}</span>
      )}
    </motion.span>
  );
}

/** One rule in an opened send: its words, why it went, where it was learned, its menu. */
function SentRuleRow({
  rule,
  carried,
}: {
  rule: SessionRule;
  carried: Carried | null;
}): React.ReactElement {
  const openChat = useOpenChat();
  return (
    <li className={cn(ROW, ROW_HOVER, "mx-0 items-start py-1.5")}>
      <span className="min-w-0 flex-1">
        <span
          dir="auto"
          title={rule.text}
          className="line-clamp-2 text-xs leading-5 text-text-secondary group-hover/row:text-text-primary"
        >
          {rule.text}
        </span>
        <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 text-2xs leading-4 text-text-tertiary">
          <span>{whySent(rule)}</span>
          {carried && (
            <>
              <span aria-hidden>·</span>
              <button
                type="button"
                onClick={() => openChat(carried.sessionId)}
                title="Open the chat it was learned in"
                className={cn(
                  "inline-flex items-center gap-1 rounded hover:text-text-primary",
                  KM_FOCUS,
                )}
              >
                {carried.from && (
                  <AgentLogo id={carried.from} size={14} className="size-3" />
                )}
                {carriedWords(carried, (id) => AGENTS[id].name)}
              </button>
            </>
          )}
        </span>
      </span>
      <RuleMenu rule={{ conventionId: rule.conventionId, text: rule.text }} />
    </li>
  );
}
