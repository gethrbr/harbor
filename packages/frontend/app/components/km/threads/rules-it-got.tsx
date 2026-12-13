/**
 * "Rules it got": the rules Harbor sent into this chat, each with what is
 * known about whether the agent kept to it. Three marks, each with its word:
 *
 * - Broke (amber): a record says so. Harbor's guard fired on a guardrail made
 *   from the rule (on the server, or a stop still on this machine), a file this
 *   chat changed trips the rule's file guard (the Changes tab's flag), or a
 *   correction Harbor caught in the chat names the rule ("Maybe broke" when
 *   only its words match).
 * - No problem seen (green): the rule has a guardrail that watched every call
 *   in this chat, and it never fired. Never "followed": the guard checks
 *   commands and files, not everything a rule can mean.
 * - Not checked (grey dot): nothing could have caught a break. The agent
 *   saying it applied the rule is shown beside it, never as the mark.
 *
 * The server's half is `services/session-rules.service.ts` in the backend.
 */
import { useMemo, useState } from "react";

import { Check, ChevronDown, TriangleAlert } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import {
  type SessionRule,
  type SessionRuleSignal,
  useSessionRules,
} from "@/lib/api/session-rules";
import { cn } from "@/lib/utils";

import { chatPaths } from "./changes-model";
import type { AgentThread, ThreadBlock } from "./model";
import { ROW, ROW_HOVER, Section } from "./panel-frame";
import { RuleMenu } from "./rule-menu";
import { groupOf, sessionsOf, useSwitchGroups } from "./switches";
import { useThreadChanges } from "./use-thread-changes";

/** How many rules show before "Show all". */
const FIRST_RULES = 5;

/** A break the app saw on this machine, beside the server's records. */
export type LocalSignal =
  | { kind: "stop"; subject: string; outcome: ThreadBlock["outcome"] }
  | { kind: "file"; path: string };

/** A file this chat changed that a rule's file guard matches. */
export interface ChatFlag {
  readonly path: string;
  readonly ruleIds: readonly string[];
}

export type RuleMark = "broke" | "maybe" | "ok" | "unchecked";

export interface MarkedRule {
  readonly rule: SessionRule;
  readonly mark: RuleMark;
  /** The status word, as the row says it. */
  readonly word: string;
  /** What the mark rests on, in plain words. */
  readonly basis: string;
}

const ORDER: Record<RuleMark, number> = {
  broke: 0,
  maybe: 1,
  ok: 2,
  unchecked: 3,
};

function quoted(text: string): string {
  return `"${text}"`;
}

/** The first break, in words. The server's own records come first. */
function breakBasis(
  signals: readonly SessionRuleSignal[],
  local: readonly LocalSignal[],
): { mark: "broke" | "maybe"; basis: string } | null {
  const stop = local.find((signal) => signal.kind === "stop");
  if (stop && stop.kind === "stop") {
    return {
      mark: "broke",
      basis:
        stop.outcome === "asked"
          ? `the guard held \`${stop.subject}\` for your OK`
          : `the guard stopped \`${stop.subject}\``,
    };
  }
  const guard = signals.find((signal) => signal.kind === "guard");
  if (guard && guard.kind === "guard") {
    const stopped = guard.mode === "BLOCK" || guard.mode === "HOLD";
    return {
      mark: "broke",
      basis: stopped
        ? `the guard stopped a \`${guard.program}\` call`
        : `the guard saw a \`${guard.program}\` call against it and only noted it`,
    };
  }
  const file = local.find((signal) => signal.kind === "file");
  if (file && file.kind === "file") {
    return { mark: "broke", basis: `this chat changed ${file.path}` };
  }
  const named = signals.find(
    (signal) => signal.kind === "correction" && signal.named,
  );
  if (named && named.kind === "correction") {
    return { mark: "broke", basis: `you corrected it: ${quoted(named.text)}` };
  }
  const like = signals.find((signal) => signal.kind === "correction");
  if (like && like.kind === "correction") {
    return {
      mark: "maybe",
      basis: `a correction here reads like it: ${quoted(like.text)}`,
    };
  }
  return null;
}

const AGENT_SAID: Record<NonNullable<SessionRule["agentSaid"]>, string> = {
  applied: "the agent says it applied it",
  "not-relevant": "the agent says it did not apply here",
  "out-of-date": "the agent says it is out of date",
};

/**
 * Each rule with its mark and the words for it, breaks first. Local signals
 * (a stop on this machine, a flagged file this chat changed) match a rule by
 * its guard keys. Pure, for its test.
 */
export function markRules(
  rules: readonly SessionRule[],
  blocked: readonly ThreadBlock[],
  flags: readonly ChatFlag[],
): MarkedRule[] {
  const marked = rules.map((rule): MarkedRule => {
    const keys = new Set(rule.guardKeys);
    const local: LocalSignal[] = [];
    for (const block of blocked) {
      if (keys.has(block.ruleId)) {
        local.push({
          kind: "stop",
          subject: block.subject,
          outcome: block.outcome,
        });
      }
    }
    for (const flag of flags) {
      if (flag.ruleIds.some((id) => keys.has(id))) {
        local.push({ kind: "file", path: flag.path });
      }
    }
    const said = rule.agentSaid ? AGENT_SAID[rule.agentSaid] : null;
    const broke = breakBasis(rule.signals, local);
    if (broke) {
      return {
        rule,
        mark: broke.mark,
        word: broke.mark === "broke" ? "Broke" : "Maybe broke",
        basis: broke.basis,
      };
    }
    if (rule.status === "ok") {
      return {
        rule,
        mark: "ok",
        word: "No problem seen",
        basis: "Harbor's guard checked each call against it",
      };
    }
    return {
      rule,
      mark: "unchecked",
      word: "Not checked",
      basis: said ?? "nothing here could catch a break",
    };
  });
  return marked.sort((a, b) => ORDER[a.mark] - ORDER[b.mark]);
}

/** The status mark: colour with a shape, the word beside it says the same. */
function StatusMark({ mark }: { mark: RuleMark }): React.ReactElement {
  if (mark === "ok") {
    return (
      <Check
        aria-hidden
        className="mt-[3px] size-3.5 flex-none text-status-success"
      />
    );
  }
  if (mark === "broke" || mark === "maybe") {
    return (
      <TriangleAlert
        aria-hidden
        className="mt-[3px] size-3.5 flex-none text-status-warning"
      />
    );
  }
  return (
    <span
      aria-hidden
      className="mt-[3px] flex size-3.5 flex-none items-center justify-center"
    >
      <span className="size-1.5 rounded-full bg-text-tertiary" />
    </span>
  );
}

function sentLabel(times: number): string {
  return times === 1
    ? "sent once"
    : `sent ${times.toLocaleString("en-US")} times`;
}

/** What the agent said about the rule in its sign-off, as the row's own line says it. */
export const AGENT_SAID_LINE: Record<
  NonNullable<SessionRule["agentSaid"]>,
  string
> = {
  applied: "Agent says it used it",
  "not-relevant": "Agent says it did not apply here",
  "out-of-date": "Agent says it is out of date",
};

/**
 * The agent's own word on the rule, from its `harbor-applied` sign-off, or
 * null when it said nothing or the mark's line already says it.
 */
export function agentSaidLine(marked: MarkedRule): string | null {
  const said = marked.rule.agentSaid;
  if (!said || marked.mark === "unchecked") return null;
  return AGENT_SAID_LINE[said];
}

function RuleRow({
  marked,
  menu,
}: {
  marked: MarkedRule;
  menu: boolean;
}): React.ReactElement {
  const { rule, word, basis } = marked;
  const line = `${word}: ${basis}`;
  const said = agentSaidLine(marked);
  return (
    <li className={cn(ROW, ROW_HOVER, "items-start py-1.5")}>
      <StatusMark mark={marked.mark} />
      <div className="min-w-0 flex-1">
        <p
          dir="auto"
          title={rule.text}
          className="line-clamp-2 text-xs leading-5 text-text-primary"
        >
          {rule.text}
        </p>
        <p
          title={`${line}. Harbor ${sentLabel(rule.timesSent)} in this chat.`}
          className="truncate text-xs leading-5 text-text-tertiary"
        >
          <span className="font-medium text-text-secondary">{word}</span>
          {`: ${basis}`}
        </p>
        {said && (
          <p
            title="The agent's own word in its sign-off, not a check."
            className="truncate text-xs leading-5 text-text-tertiary"
          >
            {said}
          </p>
        )}
      </div>
      {menu && (
        <RuleMenu rule={{ conventionId: rule.conventionId, text: rule.text }} />
      )}
    </li>
  );
}

/** This chat's agent sessions: one, or each one a switch between agents made. */
export function useChatSessions(threadId: string): string[] {
  const groups = useSwitchGroups();
  return useMemo(() => {
    const group = groupOf(groups, threadId);
    return group
      ? sessionsOf(group).map((segment) => segment.sessionId)
      : [threadId];
  }, [groups, threadId]);
}

/**
 * The Changes tab's flags on files this chat changed. None when nobody can say
 * which files those are: a flag on another chat's file is not this agent's.
 */
function useChatFlags(
  thread: AgentThread,
  edited: readonly string[] | null,
): ChatFlag[] {
  // The same query the Changes tab reads, so this asks nothing more.
  const { data } = useThreadChanges(thread.cwd, false, edited);
  return useMemo(() => {
    if (!edited || data?.kind !== "files") return [];
    const mine = chatPaths(edited, data.root, thread.cwd);
    const flags: ChatFlag[] = [];
    for (const [path, rules] of data.broken) {
      if (!mine.has(path)) continue;
      flags.push({ path, ruleIds: rules.map((rule) => rule.ruleId) });
    }
    return flags;
  }, [data, edited, thread.cwd]);
}

export interface RulesItGotProps {
  thread: AgentThread;
  /** What Harbor's guard stopped in this chat, as this machine logged it. */
  blocked: readonly ThreadBlock[];
  /** The files this chat's own tool calls changed; null when nobody can say. */
  edited?: readonly string[] | null;
}

/** The section as the Memory panel shows it: nothing while loading, on an error or with no rules. */
export function RulesItGot({
  thread,
  blocked,
  edited = null,
}: RulesItGotProps): React.ReactElement | null {
  const sessions = useChatSessions(thread.id);
  const { data } = useSessionRules(sessions);
  const flags = useChatFlags(thread, edited);
  const marked = useMemo(
    () => (data ? markRules(data.rules, blocked, flags) : []),
    [data, blocked, flags],
  );
  if (marked.length === 0) return null;
  return (
    <RulesItGotList
      marked={marked}
      truncated={data?.truncated ?? false}
      menus
    />
  );
}

/** The list itself, for its test. */
export function RulesItGotList({
  marked,
  truncated = false,
  menus = false,
}: {
  marked: readonly MarkedRule[];
  truncated?: boolean;
  /** Each row's menu (`rule-menu.tsx`). */
  menus?: boolean;
}): React.ReactElement {
  const [all, setAll] = useState(false);
  const shown = all ? marked : marked.slice(0, FIRST_RULES);
  return (
    <Section title="Rules it got" count={marked.length}>
      {shown.map((entry) => (
        <RuleRow key={entry.rule.atomId} marked={entry} menu={menus} />
      ))}
      {marked.length > FIRST_RULES && (
        <li>
          <button
            type="button"
            aria-expanded={all}
            onClick={() => setAll((open) => !open)}
            className={cn(
              ROW,
              ROW_HOVER,
              "w-[calc(100%+1rem)] text-xs text-text-tertiary hover:text-text-secondary",
              KM_FOCUS,
            )}
          >
            <ChevronDown
              aria-hidden
              className={cn(
                "size-3.5 flex-none transition-transform duration-press",
                all && "rotate-180",
              )}
            />
            {all
              ? "Show fewer"
              : `Show all ${marked.length.toLocaleString("en-US")}`}
          </button>
        </li>
      )}
      {truncated && (
        <li className="py-1 text-2xs leading-5 text-text-tertiary">
          More rules reached this chat than are listed.
        </li>
      )}
    </Section>
  );
}
