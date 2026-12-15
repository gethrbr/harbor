/**
 * "Second opinion" on the Threads page (`second-opinion-model.ts` has the rules):
 *
 * - under the newest reply, "Second opinion from Codex" (or another installed agent from its
 *   menu) sends the same question to that agent, look only;
 * - the answer streams into a panel under the reply, the two answers side by
 *   side, each under its agent's name, with what it used once it ends;
 * - "Keep in chat" leaves it under the reply as a note, and "Continue with"
 *   picks that agent for the next message, through the chat's own switch.
 */
import { useCallback, useMemo, useState } from "react";

import { X } from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { useKnowledgeItems, useSummary } from "@/components/km/api";
import { KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { startModel } from "./account-models";
import { ChatError, ChatTyping } from "./chat-parts";
import {
  agentIdOf,
  logoIdOf,
  agentName,
  type AgentThread,
  costLabel,
  costNote,
  type ThreadDetail,
  type ThreadMessage,
  type ThreadUsage,
  usageTokensLabel,
} from "./model";
import { AgentModelPicker, useAgentCatalog } from "./model-picker";
import type { OpinionAction } from "./reply-actions";
import { ReplyMarkdown } from "./reply-markdown";
import {
  askOpinion,
  closeOpinion,
  defaultOpinionAgent,
  dropKept,
  keepOpinion,
  type KeptOpinion,
  lastTurn,
  type Opinion,
  type OpinionChoice,
  opinionAgentNamed,
  opinionAgents,
  opinionText,
  opinionWords,
  readOpinionChoice,
  refusedModel,
  saveOpinionChoice,
  stopOpinion,
  useKeptOpinions,
  useOpinion,
} from "./second-opinion-model";
import { StreamingMarkdown } from "./stream";
import { activityLabel } from "./stream-model";
import { folderRules, learnedRules } from "./switches";
import { lineKey, REPLY_TEXT } from "./thread-view";
import { repoIdOf } from "./use-agent-switch";

/** One answer's heading: the agent's logo and name. */
function AgentHeading({
  vendor,
  note,
}: {
  vendor: string;
  note?: string;
}): React.ReactElement {
  const id = logoIdOf(vendor);
  return (
    <p className="flex items-center gap-1.5 text-xs font-medium leading-5 text-text-secondary">
      {id && <AgentLogo id={id} size={14} />}
      {agentName(vendor)}
      {note && <span className="font-normal text-text-tertiary">{note}</span>}
    </p>
  );
}

/** "12K in, 1.2K out, about $0.04", or on a plan, not billed per token. */
export function opinionUsageLine(usage: ThreadUsage): string {
  const tokens = usageTokensLabel(usage);
  if (usage.billing === "subscription") return `Used ${tokens}, on your plan`;
  const cost = costLabel(usage.estimatedCostUsd);
  return cost ? `Used ${tokens}, ${cost}` : `Used ${tokens}`;
}

/** The two answers side by side, and what to do with the second. */
export function OpinionPanel({
  opinion,
  first,
  onKeep,
  onContinue,
  onClose,
  onStop,
  onRetry,
  onAskWith,
}: {
  opinion: Opinion;
  /** The chat's own answer and its agent. */
  first: { vendor: string; text: string };
  onKeep: () => void;
  /** Null while the chat's own answer runs: a switch then waits for its end. */
  onContinue: (() => void) | null;
  onClose: () => void;
  onStop: () => void;
  onRetry: () => void;
  /** Ask again with another agent or model. */
  onAskWith: (choice: OpinionChoice) => void;
}): React.ReactElement {
  const words = opinionWords(opinion.parts);
  const name = agentName(opinion.vendor);
  return (
    <section
      aria-label={`Second opinion from ${name}`}
      className="mt-3 rounded-xl border border-border bg-card p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-text-tertiary">
          Second opinion, look only: {name} can read this folder but not change
          it.
        </p>
        <Button
          variant="ghost"
          aria-label="Close the second opinion"
          onClick={onClose}
          className={cn(
            "h-6 w-6 flex-none rounded-md p-0 text-text-tertiary hover:text-text-primary [&_svg]:size-3.5",
            KM_FOCUS,
          )}
        >
          <X aria-hidden />
        </Button>
      </div>
      <div className="mt-2 grid grid-cols-1 gap-3 md:grid-cols-2">
        <div
          data-opinion="first"
          className="flex min-w-0 flex-col gap-1 rounded-lg border border-border px-3 py-2"
        >
          <AgentHeading vendor={first.vendor} note="in this chat" />
          <div className="quiet-scrollbar max-h-96 overflow-y-auto">
            <ReplyMarkdown text={first.text} className={REPLY_TEXT} />
          </div>
        </div>
        <div
          data-opinion="second"
          className="flex min-w-0 flex-col gap-1 rounded-lg border border-border px-3 py-2"
        >
          <div className="flex items-center justify-between gap-2">
            <AgentHeading vendor={opinion.vendor} note="second opinion" />
            <AgentModelPicker
              vendor={opinion.vendor}
              model={opinion.model}
              disabled={opinion.running}
              onPick={(vendor, model) => onAskWith({ vendor, model })}
            />
          </div>
          <div className="quiet-scrollbar max-h-96 overflow-y-auto">
            {words !== "" && (
              <StreamingMarkdown
                text={words}
                caret={opinion.running}
                className={REPLY_TEXT}
              />
            )}
            {opinion.running && (
              <div className={words === "" ? undefined : "mt-2"}>
                <ChatTyping
                  agent={name}
                  agentId={agentIdOf(opinion.vendor)}
                  label={activityLabel(opinion.parts)}
                  since={opinion.sentAt}
                />
              </div>
            )}
            {!opinion.running && !opinion.error && words === "" && (
              <p className="text-xs text-text-tertiary">
                {name} ended without an answer.
              </p>
            )}
          </div>
          {opinion.error && (
            <ChatError>
              {opinion.error}
              {refusedModel(opinion.error) &&
                ` Pick another ${name} model above to ask again.`}
            </ChatError>
          )}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {opinion.running ? (
          <Button variant="outline" size="sm" onClick={onStop}>
            Stop
          </Button>
        ) : (
          <>
            {words !== "" && (
              <Button variant="outline" size="sm" onClick={onKeep}>
                Keep in chat
              </Button>
            )}
            {opinion.error && (
              <Button variant="outline" size="sm" onClick={onRetry}>
                Try again
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={onContinue ?? undefined}
              disabled={onContinue === null}
              title={
                onContinue === null
                  ? "Wait for the answer to end first."
                  : undefined
              }
            >
              Continue with {name}
            </Button>
          </>
        )}
        {opinion.usage && (
          <span
            title={costNote(opinion.usage.pricesAsOf)}
            className="ml-auto text-xs text-text-tertiary"
          >
            {opinionUsageLine(opinion.usage)}
          </span>
        )}
      </div>
    </section>
  );
}

/** A second opinion kept in the chat, under the reply it answered beside. */
export function KeptOpinionNote({
  opinion,
  onRemove,
}: {
  opinion: KeptOpinion;
  onRemove: () => void;
}): React.ReactElement {
  return (
    <section
      aria-label={`Second opinion from ${agentName(opinion.vendor)}`}
      className="mt-3 rounded-xl border border-border bg-card px-3 py-2"
    >
      <div className="flex items-center justify-between gap-2">
        <AgentHeading vendor={opinion.vendor} note="second opinion, kept" />
        <Button
          variant="ghost"
          aria-label="Take the second opinion out of the chat"
          onClick={onRemove}
          className={cn(
            "h-6 w-6 flex-none rounded-md p-0 text-text-tertiary hover:text-text-primary [&_svg]:size-3.5",
            KM_FOCUS,
          )}
        >
          <X aria-hidden />
        </Button>
      </div>
      <ReplyMarkdown text={opinion.text} className={cn(REPLY_TEXT, "mt-1")} />
    </section>
  );
}

/** What the page wires in: the rows under replies, `/second`, and the chats to leave out of the list. */
export interface SecondOpinion {
  afterReply: (reply: {
    key: string;
    message: ThreadMessage;
    last: boolean;
  }) => React.ReactNode;
  /**
   * The ask for one reply, for its action row (`reply-actions.tsx`), or null
   * where none applies: only the newest reply, once its answer has ended,
   * with another agent installed and the chat's folder known, and not while
   * that reply's opinion is open.
   */
  opinionFor: (reply: { key: string; last: boolean }) => OpinionAction | null;
  /** `/second [agent]`: why it could not ask, or null when it did. */
  onSecond: (words: string) => string | null;
  /** The opinions' own chats, which the list leaves out. */
  hidden: readonly string[];
}

/** The second opinion for the open chat. */
export function useSecondOpinion(input: {
  open: AgentThread | null;
  /** The chat as read (every session of a switched chat). */
  detail: ThreadDetail | null;
  /** The agent the chat is on now. */
  vendor: string | null;
  /** An answer is coming in: nothing can be asked until it ends. */
  busy: boolean;
  /** Pick an agent for the next message (the chat's switch). */
  pick: (vendor: string, model: string | null) => boolean;
}): SecondOpinion {
  const { open, detail, vendor, busy, pick } = input;
  const chatId = open?.id ?? null;
  const chatVendor = vendor ?? open?.vendor ?? "claude";
  const catalog = useAgentCatalog();
  const agents = useMemo(
    () => opinionAgents(catalog, chatVendor),
    [catalog, chatVendor],
  );
  const first = defaultOpinionAgent(
    chatVendor,
    agents.map((entry) => entry.vendor),
  );
  // The pick for chats on this agent, kept across chats; else the default agent.
  const [picked, setPicked] = useState<Record<string, OpinionChoice>>({});
  const choice = useMemo((): OpinionChoice | null => {
    const saved = picked[chatVendor] ?? readOpinionChoice(chatVendor);
    if (
      saved &&
      catalog.some((entry) => entry.vendor === saved.vendor && entry.installed)
    ) {
      return saved;
    }
    return first ? { vendor: first, model: null } : null;
  }, [picked, chatVendor, catalog, first]);
  const choose = useCallback(
    (next: OpinionChoice): void => {
      saveOpinionChoice(chatVendor, next);
      setPicked((before) => ({ ...before, [chatVendor]: next }));
    },
    [chatVendor],
  );
  const opinion = useOpinion(chatId);
  const { kept, sessions } = useKeptOpinions();
  const summary = useSummary();
  const items = useKnowledgeItems();
  const repoId = repoIdOf(open, summary.data?.repos ?? []);
  const folder = useMemo(
    () => folderRules(items.data ?? [], repoId),
    [items.data, repoId],
  );
  const messages = detail?.messages;
  const learned = detail?.learned;

  const ask = useCallback(
    (to: string, model: string | null): string | null => {
      if (!open || !chatId) return "Open a chat first.";
      if (!open.cwd)
        return "This chat's folder is not known, so no other agent can look at it.";
      if (busy) return "Wait for the answer to end first.";
      const turn = lastTurn(messages ?? []);
      if (!turn) return "There is no answer here to compare yet.";
      const replyKey = lineKey({ kind: "message", message: turn.reply });
      void askOpinion({
        chatId,
        replyKey,
        vendor: to,
        // With none picked, one the account can use (account-models.ts).
        model: startModel(
          catalog.find((entry) => entry.vendor === to),
          model,
        ),
        cwd: open.cwd,
        question: turn.question,
        text: opinionText({
          turn,
          from: chatVendor,
          learned: learnedRules(learned),
          folder,
        }),
      });
      return null;
    },
    [open, chatId, busy, messages, chatVendor, learned, folder, catalog],
  );

  const onSecond = useCallback(
    (words: string): string | null => {
      if (agents.length === 0) {
        return "No other agent Harbor can write to is installed on this Mac.";
      }
      const to = opinionAgentNamed(words, chatVendor, agents);
      if (!to) {
        return `Name one of ${agents.map((entry) => agentName(entry.vendor)).join(", ")} after /second.`;
      }
      // The model picked for that agent, else its own default.
      return ask(to, choice?.vendor === to ? choice.model : null);
    },
    [agents, chatVendor, ask, choice],
  );

  const afterReply = useCallback(
    (reply: {
      key: string;
      message: ThreadMessage;
      last: boolean;
    }): React.ReactNode => {
      if (!chatId) return null;
      const notes = kept.filter(
        (each) => each.chatId === chatId && each.replyKey === reply.key,
      );
      const panel =
        opinion && opinion.replyKey === reply.key ? (
          <OpinionPanel
            opinion={opinion}
            first={{
              vendor: reply.message.vendor ?? chatVendor,
              text: reply.message.text,
            }}
            onKeep={() => {
              keepOpinion({
                chatId,
                replyKey: opinion.replyKey,
                vendor: opinion.vendor,
                question: opinion.question,
                text: opinionWords(opinion.parts),
                at: new Date().toISOString(),
              });
              closeOpinion(chatId);
            }}
            onContinue={
              busy
                ? null
                : () => {
                    pick(opinion.vendor, opinion.model);
                    closeOpinion(chatId);
                  }
            }
            onClose={() => closeOpinion(chatId)}
            onStop={() => stopOpinion(chatId)}
            onRetry={() => void ask(opinion.vendor, opinion.model)}
            onAskWith={(next) => {
              choose(next);
              void ask(next.vendor, next.model);
            }}
          />
        ) : null;
      if (notes.length === 0) return panel;
      return (
        <>
          {notes.map((note) => (
            <KeptOpinionNote
              key={note.at}
              opinion={note}
              onRemove={() => dropKept(note)}
            />
          ))}
          {panel}
        </>
      );
    },
    [chatId, kept, opinion, chatVendor, pick, ask, choose, busy],
  );

  const opinionFor = useCallback(
    (reply: { key: string; last: boolean }): OpinionAction | null => {
      if (!reply.last || busy || !choice || !open?.cwd) return null;
      if (opinion && opinion.replyKey === reply.key) return null;
      return {
        choice,
        onPick: choose,
        onAsk: () => void ask(choice.vendor, choice.model),
        agent: agentName(choice.vendor),
      };
    },
    [busy, choice, open?.cwd, opinion, choose, ask],
  );

  return { afterReply, opinionFor, onSecond, hidden: sessions };
}
