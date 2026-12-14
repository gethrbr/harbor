/**
 * The agent asks before it acts: a card in the chat, where its working line
 * was, saying what it wants to do ("Claude Code wants to run npm publish")
 * with the whole command, the change as before and after, or the file's new
 * text under it, and the Harbor rule behind the ask when a rule is why.
 * Allow once, Allow for this chat, or Deny with a reason the agent reads.
 * Enter allows and Esc denies, unless you are typing somewhere.
 *
 * The run waits on the answer. With no answer in 10 minutes the app says no
 * for you, and the card says when that will be.
 */
import { useEffect, useRef, useState } from "react";

import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  FilePenLine,
  FilePlus2,
  Globe,
  type LucideIcon,
  SquareTerminal,
  Wrench,
} from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { timeLabel } from "@/components/km/model";
import { KM_FOCUS } from "@/components/km/parts";
import { Kbd } from "@/components/ui/kbd";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

import {
  answerApproval,
  type PendingApproval,
  usePendingApprovals,
  useWaitingThreads,
} from "./approvals-store";
import { CROSSFADE, MESSAGE } from "./chat-motion";
import type { ApprovalAsk, ApprovalDecision } from "./model";
import { shortPath } from "./stream-model";

const ACTION_ICON: Record<ApprovalAsk["action"], LucideIcon> = {
  run: SquareTerminal,
  edit: FilePenLine,
  write: FilePlus2,
  fetch: Globe,
  use: Wrench,
};

/** The last piece of a path, as the title names a file. */
function fileName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

/** What the agent wants, as one sentence's verb and object. */
export function askTitle(ask: ApprovalAsk): { verb: string; object: string } {
  switch (ask.action) {
    case "run":
      return { verb: "run", object: ask.detail };
    case "edit":
      return { verb: "edit", object: fileName(ask.file ?? ask.detail) };
    case "write":
      return { verb: "write", object: fileName(ask.file ?? ask.detail) };
    case "fetch":
      return {
        verb: ask.tool === "WebSearch" ? "search the web for" : "open",
        object: ask.detail,
      };
    default:
      return { verb: "use", object: ask.note ?? ask.tool };
  }
}

/** True when a key lands where someone types: Enter and Esc are theirs there. */
function typingIn(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT"
  );
}

/** The change as lines taken out and lines put in. */
function Diff({
  before,
  after,
}: {
  before: string;
  after: string;
}): React.ReactElement {
  const rows = [
    ...(before === ""
      ? []
      : before.split("\n").map((line) => ({ sign: "-", line }))),
    ...(after === ""
      ? []
      : after.split("\n").map((line) => ({ sign: "+", line }))),
  ];
  return (
    <div className="py-1.5">
      {rows.map((row, index) => (
        <div
          key={index}
          className={cn(
            "flex px-3",
            row.sign === "-"
              ? "bg-status-danger/[0.08]"
              : "bg-status-success/[0.08]",
          )}
        >
          <span
            aria-hidden
            className={cn(
              "w-4 flex-none select-none",
              row.sign === "-" ? "text-status-danger" : "text-status-success",
            )}
          >
            {row.sign}
          </span>
          <span className="sr-only">
            {row.sign === "-" ? "Removed: " : "Added: "}
          </span>
          <span className="whitespace-pre-wrap break-all">
            {row.line || " "}
          </span>
        </div>
      ))}
    </div>
  );
}

/** The detail under the title: the command, the change, the new text or the input. */
function AskDetail({ ask }: { ask: ApprovalAsk }): React.ReactElement | null {
  if (ask.diff) {
    return <Diff before={ask.diff.before} after={ask.diff.after} />;
  }
  if (!ask.body) return null;
  return (
    <pre className="whitespace-pre-wrap break-all px-3 py-2.5">
      {ask.action === "run" && (
        <span aria-hidden className="select-none text-text-tertiary">
          ${" "}
        </span>
      )}
      {ask.body}
    </pre>
  );
}

const BUTTON = cn(
  "inline-flex h-7 flex-none items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-xs font-medium transition-[background-color,color,transform] duration-press active:scale-[0.97] motion-reduce:active:scale-100",
  KM_FOCUS,
);

/** How long a card shows before Enter allows it. */
export const ARM_MS = 400;

export function ApprovalCard({
  card,
  agent,
  agentId,
  active,
  onAnswer,
}: {
  card: PendingApproval;
  agent: string;
  agentId: AgentId | null;
  /** The first card waiting: Enter and Esc answer it. */
  active: boolean;
  onAnswer: (decision: ApprovalDecision, reason?: string) => void;
}): React.ReactElement {
  const { ask } = card;
  const [giving, setGiving] = useState(false);
  const [reason, setReason] = useState("");
  const reasonRef = useRef<HTMLInputElement>(null);
  const answer = useRef(onAnswer);
  useEffect(() => {
    answer.current = onAnswer;
  });

  useEffect(() => {
    if (giving) reasonRef.current?.focus();
  }, [giving]);

  // Enter allows once and Esc denies, from anywhere but a place you type in
  // (and a button, where Enter presses that button).
  useEffect(() => {
    if (!active || giving) return;
    // A card that shows up under a key already down, or one pressed for
    // something else as it arrived, must not allow the command unread.
    const armedAt = Date.now() + ARM_MS;
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Enter" && (event.repeat || Date.now() < armedAt)) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        return;
      }
      if (typingIn(event.target)) return;
      if (event.key === "Enter") {
        if (event.target instanceof HTMLButtonElement) return;
        event.preventDefault();
        answer.current("allow");
      } else if (event.key === "Escape") {
        event.preventDefault();
        answer.current("deny");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, giving]);

  const Icon = ACTION_ICON[ask.action];
  const { verb, object } = askTitle(ask);
  const detail = <AskDetail ask={ask} />;
  const where = shortPath(ask.file ?? ask.cwd);

  return (
    <section
      role="alertdialog"
      aria-label={`${agent} wants to ${verb} ${object}`}
      className="overflow-hidden rounded-xl border border-border bg-card"
    >
      <header className="flex items-start gap-2.5 px-3.5 pb-2.5 pt-3">
        <span className="relative mt-px grid size-5 flex-none place-items-center">
          {agentId ? (
            <AgentLogo id={agentId} size={16} />
          ) : (
            <Icon aria-hidden className="size-4 text-text-secondary" />
          )}
          {/* Waiting on you: the one warm mark on the card. */}
          <span
            aria-hidden
            className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-sun ring-2 ring-card"
          />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm leading-5 text-text-primary">
            <span className="font-medium">{agent}</span>
            <span className="text-text-secondary"> wants to {verb} </span>
            <code className="break-all rounded-md bg-muted px-1 py-px font-mono text-xs text-text-primary">
              {object}
            </code>
          </p>
          <p className="mt-0.5 truncate text-xs leading-4 text-text-tertiary">
            {ask.note ? `${ask.note}. ` : ""}
            <span className="font-mono">{where}</span>
          </p>
          {/* Only when a Harbor rule is why it asks; the agent's own prompt names none. */}
          {ask.rule && (
            <p
              dir="auto"
              className="mt-0.5 text-xs leading-5 text-text-tertiary"
            >
              Rule: {ask.rule.text}
            </p>
          )}
        </div>
        <span
          title={`No answer by ${timeLabel(ask.expiresAt)} means no`}
          className="mt-0.5 flex-none text-xs tabular-nums leading-4 text-text-tertiary"
        >
          Waits until {timeLabel(ask.expiresAt)}
        </span>
      </header>

      {ask.diff || ask.body ? (
        <div className="quiet-scrollbar mx-3.5 max-h-52 overflow-auto rounded-lg border border-border bg-muted/50 font-mono text-xs leading-5 text-text-primary">
          {detail}
        </div>
      ) : null}

      <footer className="flex min-h-12 items-center gap-2 px-3.5 py-2.5">
        <AnimatePresence initial={false} mode="popLayout">
          {giving ? (
            <motion.form
              key="reason"
              className="flex min-w-0 flex-1 items-center gap-2"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={CROSSFADE}
              onSubmit={(event) => {
                event.preventDefault();
                onAnswer("deny", reason);
              }}
            >
              <input
                ref={reasonRef}
                value={reason}
                maxLength={500}
                onChange={(event) => setReason(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  event.preventDefault();
                  setGiving(false);
                }}
                aria-label={`Why not? ${agent} reads this`}
                placeholder={`Why not? ${agent} reads this`}
                className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 text-xs text-text-primary placeholder:text-text-tertiary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              <button
                type="submit"
                className={cn(
                  BUTTON,
                  "text-status-danger hover:bg-status-danger/10",
                )}
              >
                Deny
                <Kbd className="bg-status-danger/10 text-status-danger">↵</Kbd>
              </button>
            </motion.form>
          ) : (
            <motion.div
              key="choices"
              className="flex min-w-0 flex-1 items-center gap-1.5"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={CROSSFADE}
            >
              <button
                type="button"
                onClick={() => setGiving(true)}
                className={cn(
                  BUTTON,
                  "-ml-2 mr-auto px-2 text-text-tertiary hover:bg-accent hover:text-text-primary",
                )}
              >
                Say why
              </button>
              <button
                type="button"
                onClick={() => onAnswer("deny")}
                className={cn(
                  BUTTON,
                  "text-status-danger hover:bg-status-danger/10",
                )}
              >
                Deny
                {active && <Kbd>Esc</Kbd>}
              </button>
              <button
                type="button"
                title={
                  ask.rule
                    ? `Also allows ${ask.scope} waiting now. A Harbor rule asks every time`
                    : `Harbor answers ${ask.scope} for you for the rest of this chat`
                }
                onClick={() => onAnswer("allow-always")}
                className={cn(
                  BUTTON,
                  "border border-border text-text-primary hover:bg-accent",
                )}
              >
                Allow for this chat
              </button>
              <button
                type="button"
                onClick={() => onAnswer("allow")}
                className={cn(
                  BUTTON,
                  "bg-primary text-primary-foreground hover:bg-primary/90",
                )}
              >
                Allow once
                {active && (
                  <Kbd className="bg-primary-foreground/15 text-primary-foreground">
                    ↵
                  </Kbd>
                )}
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </footer>
    </section>
  );
}

/**
 * Every card waiting in a chat, oldest first; Enter and Esc answer the top
 * one. A card leaves as it is answered, and the ones under it move up.
 */
export function ApprovalStack({
  threadId,
  agent,
  agentId,
}: {
  threadId: string;
  agent: string;
  agentId: AgentId | null;
}): React.ReactElement {
  const cards = usePendingApprovals(threadId);
  const reduced = useReducedMotion() ?? false;
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-2">
      <AnimatePresence initial={false}>
        {cards.map((card, index) => (
          <motion.div
            key={card.ask.approvalId}
            layout={reduced ? false : "position"}
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={
              reduced
                ? { opacity: 0, transition: CROSSFADE }
                : { opacity: 0, scale: 0.98, transition: { duration: 0.14 } }
            }
            transition={reduced ? CROSSFADE : MESSAGE}
          >
            <ApprovalCard
              card={card}
              agent={agent}
              agentId={agentId}
              active={index === 0}
              onAnswer={(decision, reason) => {
                setError(null);
                answerApproval(card, decision, reason).catch(() =>
                  setError(
                    "Harbor could not pass your answer on. Restart Harbor if this keeps happening.",
                  ),
                );
              }}
            />
          </motion.div>
        ))}
      </AnimatePresence>
      {error && (
        <p role="alert" className="text-xs text-status-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * "Needs you" for a chat in the list while an approval card waits in it:
 * the warm dot the card carries, and the words. Draws nothing otherwise.
 */
export function NeedsYouBadge({
  threadId,
}: {
  threadId: string;
}): React.ReactElement {
  const waiting = useWaitingThreads().has(threadId);
  return (
    <AnimatePresence initial={false}>
      {waiting && (
        <motion.span
          key="needs-you"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={CROSSFADE}
          className="inline-flex flex-none items-center text-2xs font-medium leading-4 text-sun-text"
        >
          Needs you
        </motion.span>
      )}
    </AnimatePresence>
  );
}
