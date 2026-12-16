/**
 * The Memory tab, in the order a person asks about it:
 *
 * 1. What the agent knows in this chat right now: the rules it got, each
 *    marked Broke, No problem seen or Not checked (`rules-it-got.tsx`).
 * 2. What Harbor learned in this chat, with Undo; a learning that waits for a
 *    decision carries its choices in the same row (no second list).
 * 3. What Harbor's guard stopped, and the guardrails here.
 * 4. The rest of the project's memory: the agent's other rules here, how-tos
 *    and skills, and what other chats taught Harbor lately.
 * 5. The thread's own facts (agent, project, branch, tokens, cost, limits),
 *    quietly at the bottom, as Linear shows an issue's properties.
 *
 * Built from `panel-frame.tsx`: one padding, hairlines between sections, no boxes.
 */
import { useMemo, useState } from "react";

import {
  ChevronDown,
  CircleDot,
  GitBranch,
  Lightbulb,
  ShieldAlert,
  X,
} from "lucide-react";
import { Link } from "react-router";

import { AgentLogo } from "@/components/km/agent-logo";
import { dayLabel, timeLabel } from "@/components/km/model";
import { KM_FOCUS } from "@/components/km/parts";
import { KM_PATHS, knowledgePath } from "@/components/km/paths";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useSessionRules } from "@/lib/api/session-rules";
import { cn } from "@/lib/utils";

import { useChatToFixContext } from "./chat-to-fix";
import { FixControls, fixState, useFixLine } from "./fix-controls";
import {
  firstLine,
  type FolderMemory,
  type HarborLearning,
  useThreadMemory,
} from "./folder-memory";
import { HarborHereRows } from "./harbor-here";
import { useLivePlan } from "./live-plan";
import { LEARNED_STATE, PREFERENCE_LIVE } from "./memory-lines";
import { MemorySearchField } from "./memory-search-panel";
import {
  agentIdOf,
  agentName,
  type AgentThread,
  contextLabel,
  contextShare,
  CONTEXT_WARN_SHARE,
  costLabel,
  costNote,
  currentLimits,
  LIMIT_WARN_PERCENT,
  limitValue,
  planName,
  sentAnything,
  type ThreadBlock,
  type ThreadLearning,
  type ThreadLearningStatus,
  type ThreadUsage,
  usageTokensLabel,
  withLivePlan,
} from "./model";
import { ROW, ROW_HOVER, Section } from "./panel-frame";
import { RuleMenu } from "./rule-menu";
import { useChatSessions } from "./rules-it-got";
import { WorkHere } from "./work-here-panel";

function times(count: number, one: string, many: string): string {
  return count === 1 ? one : `${count} ${many}`;
}

/** "Harbor gave Claude Code the rules with the first prompt and 2 updates as the work moved." */
export function memorySentence(thread: AgentThread): string {
  const { delivery } = thread;
  const agent = agentName(thread.vendor);
  if (!sentAnything(delivery)) {
    return `Harbor sent nothing in this chat. It had no rules for this project yet, or it is not on in ${agent}.`;
  }
  const parts: string[] = [];
  if (delivery.start > 0) parts.push("the rules with the first prompt");
  if (delivery.updates > 0) {
    parts.push(
      `${times(delivery.updates, "an update", "updates")} as the work moved`,
    );
  }
  if (delivery.afterCompact > 0) {
    parts.push(
      `the rules again ${times(delivery.afterCompact, "once", "times")} after compaction`,
    );
  }
  const list =
    parts.length === 1
      ? parts[0]
      : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return `Harbor gave ${agent} ${list}.`;
}

/** How many rule lines show before "Show all". */
const FIRST_RULES = 3;

/** The words for where a learning stands, as the chat's own line says them. */
function learnedState(
  learning: ThreadLearning,
  status: ThreadLearningStatus,
): string {
  if (learning.kind === "PREFERENCE" && status === "live") {
    return PREFERENCE_LIVE;
  }
  return LEARNED_STATE[status];
}

// The frame pieces moved to `panel-frame.tsx`; the other Memory sections still import them from here.
export { ROW, ROW_HOVER, Section } from "./panel-frame";

/** The kind of a row, as a 14px mark in the row's first column. */
function Mark({
  icon: Icon,
  className,
}: {
  icon: React.ComponentType<{ className?: string }>;
  className?: string;
}): React.ReactElement {
  return (
    <Icon
      aria-hidden
      className={cn("size-3.5 flex-none text-text-tertiary", className)}
    />
  );
}

/**
 * One learning with where it stands and Undo. `onUndo` resolves true when it
 * was taken back; false leaves it as it was (the caller said why). Undo shows
 * on hover or focus, as a Linear row's actions do.
 */
function LearnedRow({
  learning,
  onUndo,
}: {
  learning: ThreadLearning;
  onUndo?: (learning: ThreadLearning) => Promise<boolean>;
}): React.ReactElement {
  const [undone, setUndone] = useState(false);
  const [pending, setPending] = useState(false);
  const status: ThreadLearningStatus = undone ? "dismissed" : learning.status;
  const undo = async (): Promise<void> => {
    if (!onUndo || pending) return;
    setPending(true);
    try {
      if (await onUndo(learning)) setUndone(true);
    } finally {
      setPending(false);
    }
  };
  return (
    <li className={cn(ROW, ROW_HOVER, "relative items-start py-1.5")}>
      <Mark icon={Lightbulb} className="mt-[3px]" />
      <div className="min-w-0 flex-1">
        <p
          dir="auto"
          title={learning.text}
          className={cn(
            "line-clamp-2 text-xs leading-5 text-text-primary",
            status === "dismissed" &&
              "text-text-tertiary line-through decoration-text-tertiary",
          )}
        >
          {learning.text}
        </p>
        <p className="text-xs leading-5 text-text-tertiary">
          {undone ? "Undone" : learnedState(learning, status)}
        </p>
      </div>
      {onUndo && status !== "dismissed" && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={pending}
          onClick={() => void undo()}
          className={cn(
            // Floats over the text's end on hover, so the text keeps the whole width.
            "absolute right-1.5 top-1.5 opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100",
            pending && "opacity-100",
          )}
        >
          {pending ? "Undoing" : "Undo"}
        </Button>
      )}
    </li>
  );
}

/** One learning from this chat that waits in To fix, with its choices. */
function ToFixRow({
  learning,
}: {
  learning: ThreadLearning;
}): React.ReactElement {
  const fix = useFixLine(learning);
  return (
    <li className={cn(ROW, "items-start py-1.5")}>
      <Mark icon={CircleDot} className="mt-[3px]" />
      <div className="min-w-0 flex-1">
        <p
          dir="auto"
          title={learning.text}
          className={cn(
            "line-clamp-2 text-xs leading-5 text-text-primary",
            fix.dropped &&
              "text-text-tertiary line-through decoration-text-tertiary",
          )}
        >
          {learning.text}
        </p>
        <p className="text-xs leading-5 text-text-tertiary">
          {fix.decided ?? (fix.item ? fixState(fix.item) : "")}
        </p>
        <FixControls line={fix} className="mt-1" />
      </div>
    </li>
  );
}

/**
 * "Learned in this chat": every learning once. The ones that wait for a
 * decision come first, with their choices in the row (they used to repeat in
 * a "To fix from this chat" list above); the rest carry Undo. Ends with the
 * way to everything in To fix.
 */
function LearnedSection({
  learned,
  onUndo,
}: {
  learned: readonly ThreadLearning[];
  onUndo?: (learning: ThreadLearning) => Promise<boolean>;
}): React.ReactElement | null {
  const toFix = useChatToFixContext();
  if (learned.length === 0) return null;
  const waits = (learning: ThreadLearning): boolean =>
    toFix?.byLearning.has(learning.id) ?? false;
  const waiting = learned.filter(waits);
  const rest = learned.filter((learning) => !waits(learning));
  return (
    <Section title="Learned in this chat" count={learned.length}>
      {waiting.map((learning) => (
        <ToFixRow key={learning.id} learning={learning} />
      ))}
      {rest.map((learning) => (
        <LearnedRow key={learning.id} learning={learning} onUndo={onUndo} />
      ))}
      {toFix && waiting.length > 0 && toFix.total > 0 && (
        <li>
          <Link
            to={KM_PATHS.overview}
            className={cn(
              ROW,
              ROW_HOVER,
              "w-[calc(100%+1rem)] text-xs text-text-secondary hover:text-text-primary",
              KM_FOCUS,
            )}
          >
            All {toFix.total.toLocaleString("en-US")} in To fix
          </Link>
        </li>
      )}
    </Section>
  );
}

function StoppedRow({ block }: { block: ThreadBlock }): React.ReactElement {
  return (
    <li className={cn(ROW, "items-start py-1.5")}>
      <Mark icon={ShieldAlert} className="mt-[3px]" />
      <div className="min-w-0 flex-1">
        <code
          title={block.subject}
          className="block truncate font-mono text-2xs leading-5 text-text-primary"
        >
          {block.subject}
        </code>
        {block.outcome === "asked" && (
          <p className="text-xs leading-5 text-text-secondary">
            Held for your OK
          </p>
        )}
        <p dir="auto" className="text-xs leading-5 text-text-tertiary">
          Rule: {block.rule}
        </p>
      </div>
    </li>
  );
}

/** A rule's words, compared loosely: case, spacing and a closing full stop do not count. */
export function ruleKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.\s]+$/, "")
    .trim();
}

function RulesSection({
  agent,
  memory,
  menus,
  sent,
}: {
  agent: string;
  memory: FolderMemory;
  /** Each row's menu (`rule-menu.tsx`); off where Harbor cannot be asked. */
  menus: boolean;
  /** The rules "Rules it got" lists already (by `ruleKey`): left out here, not said twice. */
  sent?: ReadonlySet<string>;
}): React.ReactElement | null {
  const [all, setAll] = useState(false);
  const refs = menus ? memory.refs : undefined;
  const rows = memory.lines
    .map((line, index) => ({ line, ref: refs?.[index] }))
    .filter(({ line }) => !sent?.has(ruleKey(line)));
  const dropped = memory.lines.length - rows.length;
  if (rows.length === 0) return null;
  const shown = all ? rows : rows.slice(0, FIRST_RULES);
  return (
    <Section
      title={
        dropped > 0 ? `${agent}'s other rules here` : `${agent}'s rules here`
      }
      count={Math.max(rows.length, memory.rules - dropped)}
    >
      {shown.map(({ line, ref }, index) => {
        return (
          <li
            key={`${index}-${line}`}
            className={cn(ROW, ROW_HOVER, "items-start py-1.5")}
          >
            <span
              dir="auto"
              title={line}
              className="line-clamp-2 min-w-0 flex-1 text-xs leading-5 text-text-secondary group-hover/row:text-text-primary"
            >
              {line}
            </span>
            {ref && (
              <RuleMenu
                rule={{
                  conventionId: ref.conventionId,
                  text: line,
                  itemId: ref.itemId,
                }}
              />
            )}
          </li>
        );
      })}
      {rows.length > FIRST_RULES && (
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
              : `Show all ${rows.length.toLocaleString("en-US")}`}
          </button>
        </li>
      )}
    </Section>
  );
}

/** "9:46 AM" today, "Yesterday", then "Dec 9": a Linear row's right edge. */
function whenLabel(at: string, now: Date): string {
  const day = dayLabel(at, now);
  return day === "Today" ? timeLabel(at) : day;
}

function ElsewhereRow({
  learning,
  now,
  menus,
}: {
  learning: HarborLearning;
  now: Date;
  menus: boolean;
}): React.ReactElement {
  const words = firstLine(learning.text) || learning.text;
  const when = learning.at ? whenLabel(learning.at, now) : null;
  return (
    <li className={cn(ROW, ROW_HOVER, "items-start")}>
      <Link
        to={`${knowledgePath("learnings")}&item=${encodeURIComponent(learning.id)}`}
        title={when ? `Learned ${when}: ${learning.text}` : learning.text}
        className={cn(
          "flex min-w-0 flex-1 items-start gap-2.5 rounded-md py-1.5",
          KM_FOCUS,
        )}
      >
        <span
          dir="auto"
          className="line-clamp-2 min-w-0 flex-1 text-xs leading-5 text-text-secondary group-hover/row:text-text-primary"
        >
          {words}
        </span>
        {when && (
          <span className="flex-none text-2xs leading-5 tabular-nums text-text-tertiary">
            {when}
          </span>
        )}
      </Link>
      {menus && (
        <RuleMenu
          className="mt-1"
          rule={{
            conventionId: learning.ruleId ?? null,
            text: words,
            itemId: learning.id,
          }}
        />
      )}
    </li>
  );
}

/**
 * In place of what the chat learned and stopped while the chat is read: two
 * quiet bars on the quiet line's 20px rows, after the 150ms every skeleton
 * waits (`.skeleton-group` in app.css), so "nothing yet" is never said early.
 */
function ReadingLines(): React.ReactElement {
  const bar = "h-2 rounded-sm bg-muted motion-reduce:animate-none";
  return (
    <div role="status" className="skeleton-group flex flex-col">
      <span className="sr-only">Reading what this chat learned</span>
      <div aria-hidden className="flex h-5 items-center">
        <Skeleton className={cn(bar, "w-[78%]")} />
      </div>
      <div aria-hidden className="flex h-5 items-center">
        <Skeleton className={cn(bar, "w-[46%]")} />
      </div>
    </div>
  );
}

/** The one quiet line when nothing was learned, stopped or brought over. */
function quietLine(
  agent: string,
  learnedKnown: boolean,
  memory: FolderMemory | null,
): string {
  const head = learnedKnown
    ? "Nothing learned or stopped in this chat yet."
    : "Nothing stopped in this chat yet.";
  if (!memory) return head;
  const rules =
    memory.rules === 0
      ? "no rules"
      : `${memory.rules.toLocaleString("en-US")} ${memory.rules === 1 ? "rule" : "rules"}`;
  return `${head} ${agent} gets ${rules} here.`;
}

/** One of the thread's facts, as a Linear property row: a quiet label, then its value. */
export function Property({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <li className={cn(ROW, "items-start py-1.5 text-xs leading-5")}>
      <span className="w-20 flex-none font-medium text-text-tertiary">
        {label}
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-2 font-medium text-text-secondary">
        {children}
      </span>
    </li>
  );
}

/** A value that may run to a second line rather than be cut off at the panel's edge. */
const USAGE_VALUE = "min-w-0 leading-5 tabular-nums [overflow-wrap:anywhere]";

/**
 * How full the context is, the tokens, and what they cost. On the person's
 * plan there is no dollar figure (a list-price estimate is not money spent):
 * the plan's limits when the agent recorded them, else one quiet line. On an
 * API key the cost estimate; when billing is unknown the same figure, named as
 * the API price equivalent it is.
 *
 * Claude Code's transcripts record neither its sign-in nor its limits, so the
 * newest run Harbor started reports them (`useLivePlan`): those fill in what
 * the chat itself does not say.
 */
function UsageRows({
  usage: chatUsage,
  vendor,
  now = Date.now(),
}: {
  usage: ThreadUsage;
  vendor: string;
  now?: number;
}): React.ReactElement {
  const plan = useLivePlan(vendor);
  const usage = withLivePlan(chatUsage, plan);
  // The limits came from the agent's newest run, not from this chat's own count.
  const liveLimits = plan !== null && usage.limits === plan.limits;
  const cost = costLabel(usage.estimatedCostUsd);
  const limits = currentLimits(usage, now);
  const tokens = usageTokensLabel(usage);
  const context = contextLabel(usage.context);
  const share = contextShare(usage.context);
  return (
    <>
      {context && (
        <Property label="Context">
          <span
            title="Tokens in the agent's context at its last call, of all its model can hold. The agent compacts or forgets older parts as it fills."
            className={cn(
              USAGE_VALUE,
              share !== null &&
                share > CONTEXT_WARN_SHARE &&
                "text-status-warning",
            )}
          >
            {context}
          </span>
        </Property>
      )}
      {/* Antigravity records none: no row rather than "0 in, 0 out". */}
      {usage.input + usage.cacheRead + usage.cacheWrite + usage.output > 0 && (
        <Property label="Tokens">
          <span
            title={
              usage.cacheRead > 0
                ? `Everything the model read and wrote in this chat. ${usage.cacheRead.toLocaleString("en-US")} of the input was read back from the cache: the model reads the chat again on each call.`
                : "Everything the model read and wrote in this chat."
            }
            className={USAGE_VALUE}
          >
            {tokens}
          </span>
        </Property>
      )}
      {usage.billing === "subscription" ? (
        limits.length > 0 ? (
          limits.map((limit) => (
            <Property key={limit.label} label={limit.label}>
              <span
                title={
                  liveLimits
                    ? `How much of your ${planName(vendor)}'s ${limit.label.toLowerCase()} is used, as ${agentName(vendor)} last said on this computer. A plan is not billed per token.`
                    : `How much of your ${planName(vendor)}'s ${limit.label.toLowerCase()} was used at this chat's last call. A plan is not billed per token.`
                }
                className={cn(
                  USAGE_VALUE,
                  limit.usedPercent > LIMIT_WARN_PERCENT &&
                    "text-status-warning",
                )}
              >
                {limitValue(limit, now)}
              </span>
            </Property>
          ))
        ) : (
          <Property label="Billing">
            <span
              title="This chat ran on your plan, so its tokens are not billed one by one."
              className={cn(USAGE_VALUE, "text-text-tertiary")}
            >
              On your {planName(vendor)}, not billed per token
            </span>
          </Property>
        )
      ) : (
        cost && (
          <Property label={usage.billing === "api" ? "Cost" : "API price"}>
            <span
              title={
                usage.billing === "api"
                  ? costNote(usage.pricesAsOf)
                  : `API price equivalent: what these tokens would cost at list prices as of ${usage.pricesAsOf}. An estimate, not money spent: a Claude or ChatGPT plan is not billed per token.`
              }
              className={USAGE_VALUE}
            >
              {cost}
            </span>
          </Property>
        )
      )}
    </>
  );
}

export interface MemoryCardProps {
  thread: AgentThread;
  /**
   * What Harbor learned in this chat. Null when Harbor could not be asked:
   * then the card says nothing about learnings.
   */
  learned: readonly ThreadLearning[] | null;
  /** What Harbor's guard stopped in this chat. */
  blocked: readonly ThreadBlock[];
  /** The rules the agent works by in this chat's folder; null while unknown. */
  memory: FolderMemory | null;
  /** The newest Harbor learnings in this project from other chats. */
  elsewhere: readonly HarborLearning[];
  /** Undo on a learning; without it (no Harbor to ask) there is no Undo. */
  onUndoLearning?: (learning: ThreadLearning) => Promise<boolean>;
  /** The clock the rows' times read against. */
  now?: Date;
  className?: string;
  /** Shown as a close button when the card floats over the chat. */
  onClose?: () => void;
  /** Leave out the card's own "Memory" heading: a tab above it already says it. */
  bare?: boolean;
  /** The tokens the chat used and a cost estimate; null or absent while unknown. */
  usage?: ThreadUsage | null;
  /** The files this chat's own tool calls changed; null or absent when nobody can say. */
  edited?: readonly string[] | null;
  /** "Rules it got" (`rules-it-got.tsx`), drawn after what the guard stopped. */
  rulesGot?: React.ReactNode;
  /** "Guardrails here" (`chat-guardrails.tsx`), drawn after what the guard stopped. */
  guardrails?: React.ReactNode;
  /** "How-tos here" and the agent's skills (`work-here-panel.tsx`), drawn after its rules. */
  workHere?: React.ReactNode;
  /** More rows for the Thread section: where its work was handed off to or picked up from. */
  threadRows?: React.ReactNode;
  /** Harbor's setup here (`harbor-here.tsx`): drawn in place of the plain Project row. */
  harborRows?: React.ReactNode;
  /** The search over Harbor's memory (`memory-search-panel.tsx`), drawn first. */
  search?: React.ReactNode;
  /** Each rule row's menu (`rule-menu.tsx`): Open, Edit, Wrong here, Turn off. */
  ruleMenus?: boolean;
  /** The rules "Rules it got" lists (by `ruleKey`), left out of the folder's rules so none shows twice. */
  sentRules?: ReadonlySet<string>;
  /** The chat is still being read: its learnings and stops show as a skeleton, not as "nothing". */
  reading?: boolean;
}

export function MemoryCard({
  thread,
  learned,
  blocked,
  memory,
  elsewhere,
  onUndoLearning,
  now = new Date(),
  className,
  onClose,
  bare = false,
  usage = null,
  rulesGot = null,
  guardrails = null,
  workHere = null,
  threadRows = null,
  harborRows = null,
  search = null,
  ruleMenus = false,
  sentRules,
  reading = false,
}: MemoryCardProps): React.ReactElement {
  const agentId = agentIdOf(thread.vendor);
  const agent = agentName(thread.vendor);
  const learnedHere = learned ?? [];
  const nothing =
    learnedHere.length === 0 && blocked.length === 0 && elsewhere.length === 0;
  return (
    <aside
      aria-label="Memory in this thread"
      className={cn(
        "quiet-scrollbar flex min-h-0 flex-col gap-2 overflow-y-auto px-4 pb-6",
        bare && "pt-3",
        className,
      )}
    >
      {!bare && (
        <div className="-mb-3 flex h-11 flex-none items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-text-primary">Memory</h3>
          {onClose && (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Close memory"
              onClick={onClose}
              className={cn(
                "size-6 rounded-md text-text-tertiary hover:text-text-primary [&_svg]:size-3.5",
                KM_FOCUS,
              )}
            >
              <X />
            </Button>
          )}
        </div>
      )}
      {search}
      {/* First: what the agent knows in this chat right now, and whether it kept to it. */}
      {rulesGot}
      {reading ? (
        <ReadingLines />
      ) : (
        nothing && (
          <p className="text-xs leading-5 text-text-tertiary">
            {quietLine(agent, learned !== null, memory)}
          </p>
        )
      )}
      {/* Then what Harbor learned here; what waits for the person leads, with its choices. */}
      {!reading && (
        <LearnedSection learned={learnedHere} onUndo={onUndoLearning} />
      )}
      {!reading && blocked.length > 0 && (
        <Section title="Stopped" count={blocked.length}>
          {blocked.map((block, index) => (
            <StoppedRow key={`${block.at}-${index}`} block={block} />
          ))}
        </Section>
      )}
      {guardrails}
      {memory && memory.rules > 0 && (
        <RulesSection
          key={`${memory.repoId}-${agent}`}
          agent={agent}
          memory={memory}
          menus={ruleMenus}
          sent={sentRules}
        />
      )}
      {workHere}
      {elsewhere.length > 0 && (
        <Section title="Learned lately here" count={elsewhere.length}>
          {elsewhere.map((learning) => (
            <ElsewhereRow
              key={learning.id}
              learning={learning}
              now={now}
              menus={ruleMenus}
            />
          ))}
        </Section>
      )}
      <Section title="Thread">
        <Property label="Agent">
          {agentId && <AgentLogo id={agentId} size={14} />}
          <span className="truncate">{agent}</span>
        </Property>
        {harborRows ??
          (thread.repo && (
            <Property label="Project">
              <span className="truncate">{thread.repo}</span>
            </Property>
          ))}
        {thread.branch && (
          <Property label="Branch">
            <GitBranch
              aria-hidden
              className="size-3.5 flex-none text-text-tertiary"
            />
            <span title={thread.branch} className="truncate font-mono text-2xs">
              {thread.branch}
            </span>
          </Property>
        )}
        <Property label="Active">
          <span className="truncate">
            {dayLabel(thread.at, now)}, {timeLabel(thread.at)}
          </span>
        </Property>
        {threadRows}
        {usage && (
          <UsageRows usage={usage} vendor={thread.vendor} now={now.getTime()} />
        )}
      </Section>
    </aside>
  );
}

/** Where the rules this chat got went: the rail along the chat's right edge. */
function RailPointer({
  count,
}: {
  count: number | null;
}): React.ReactElement | null {
  if (count === null || count === 0) return null;
  return (
    <p className="text-xs leading-5 text-text-tertiary">
      The {count === 1 ? "rule" : `${count} rules`} this chat got{" "}
      {count === 1 ? "is" : "are"} in the rail beside the chat. Press{" "}
      <kbd className="rounded border border-border px-1 font-mono text-2xs text-text-secondary">
        ]
      </kbd>{" "}
      to open it.
    </p>
  );
}

/** The card with what it reads from Harbor's lists: the folder's rules and other chats' learnings. */
export function ThreadMemoryCard(
  props: Omit<MemoryCardProps, "memory" | "elsewhere">,
): React.ReactElement {
  const { memory, elsewhere } = useThreadMemory(
    props.thread.cwd,
    agentIdOf(props.thread.vendor),
    props.learned,
  );
  // The same list "Rules it got" reads (cached), so the folder's rules can leave those out.
  const { data: sent } = useSessionRules(useChatSessions(props.thread.id));
  const sentRules = useMemo(
    () => new Set((sent?.rules ?? []).map((rule) => ruleKey(rule.text))),
    [sent],
  );
  return (
    <MemoryCard
      {...props}
      memory={memory}
      elsewhere={elsewhere}
      sentRules={sentRules}
      // What the agent holds in this chat lives in the memory rail beside
      // the chat (`memory-rail.tsx`); the tab says where, not the list again.
      rulesGot={<RailPointer count={sent?.rules.length ?? null} />}
      workHere={<WorkHere thread={props.thread} />}
      search={<MemorySearchField thread={props.thread} />}
      ruleMenus
      harborRows={
        <HarborHereRows
          folder={props.thread.cwd}
          repo={props.thread.repo}
          vendor={props.thread.vendor}
        />
      }
    />
  );
}
