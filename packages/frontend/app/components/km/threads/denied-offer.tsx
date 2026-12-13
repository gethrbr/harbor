/**
 * After a no with a reason: the chat offers to keep the reason. "Make this a
 * rule" saves it as a Harbor rule for the chat's project, and the line turns
 * into "Harbor learned" with Undo. When what was refused is a shell command,
 * "Always ask me" and "Always stop this" open the Blocked commands dialog on
 * it (`chat-guardrails.tsx`), the reason as what it tells the agent.
 *
 * The offer stays until it is used, put aside, or the chat's next message is
 * sent.
 */
import { useState } from "react";

import { X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { type Denial, dropDenial, useDenials } from "./approvals-store";
import { GuardCommandButtons } from "./chat-guardrails";
import { ChatLearned } from "./memory-lines";
import type { ThreadLearning } from "./model";

/** A rule the offer saved: what Undo takes back. */
export interface SavedRule {
  historyIds: readonly string[];
  wroteFiles: boolean;
}

/** What the offers can do, from the page that knows the chat's project. */
export interface DenialActions {
  /** Where a saved rule goes, as the person reads it: "in harbor", "in every project". */
  where: string;
  /** Save the words as a rule. Null when it was not saved (the caller said why). */
  saveRule: (text: string) => Promise<SavedRule | null>;
  /** Take a saved rule back. True when it is gone. */
  undoRule: (saved: SavedRule) => Promise<boolean>;
}

/** The longest command Blocked commands takes as typed. */
export const MAX_HELD_COMMAND = 300;

/** The command a no refused, when it is one plain shell command a rule can name; else null. */
export function deniedCommand(denial: Denial): string | null {
  const { ask } = denial;
  if (ask.tool !== "Bash" || ask.action !== "run") return null;
  const command = (ask.body ?? ask.detail).trim();
  // A clipped, long or many-line command is not one a Hold can name exactly.
  if (command === "" || command.includes("\n")) return null;
  return command.length <= MAX_HELD_COMMAND ? command : null;
}

/** The saved rule, as the "Harbor learned" line reads it. */
function learnedLine(denial: Denial): ThreadLearning {
  return {
    id: `denied-${denial.ask.approvalId}`,
    shortId: null,
    text: denial.reason,
    kind: null,
    status: "live",
    createdAt: new Date().toISOString(),
    sessionId: denial.threadId,
    said: denial.reason,
    recommendationId: null,
    rule: null,
    messageIndex: null,
  };
}

const QUIET = "-my-0.5 h-7 flex-none px-2 text-xs text-text-secondary";

export function DeniedOffer({
  denial,
  actions,
}: {
  denial: Denial;
  actions: DenialActions;
}): React.ReactElement | null {
  const [saved, setSaved] = useState<SavedRule | null>(null);
  const [busy, setBusy] = useState(false);
  const command = deniedCommand(denial);

  const makeRule = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const done = await actions.saveRule(denial.reason);
      if (done) setSaved(done);
    } finally {
      setBusy(false);
    }
  };
  const guardButtons = command && (
    <GuardCommandButtons command={command} why={denial.reason} />
  );

  if (saved) {
    return (
      <div>
        <ChatLearned
          learning={learnedLine(denial)}
          onUndo={
            saved.historyIds.length > 0
              ? () => actions.undoRule(saved)
              : undefined
          }
        />
        {guardButtons && (
          <div className="flex justify-end gap-1">{guardButtons}</div>
        )}
      </div>
    );
  }
  return (
    <div className="py-1.5">
      <div className="flex items-start gap-2.5 rounded-xl border border-border bg-card px-3.5 py-2.5">
        <div className="min-w-0 flex-1">
          <p className="text-xs leading-5 text-text-tertiary">
            <span className="font-medium text-text-primary">You said no</span>
            {" · Keep the reason as a rule "}
            {actions.where}?
          </p>
          <p dir="auto" className="text-sm leading-5 text-text-primary">
            {denial.reason}
          </p>
          <div className="-ml-2 mt-1 flex flex-wrap items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void makeRule()}
              className={cn(QUIET, "text-text-primary")}
            >
              {busy ? "Saving" : "Make this a rule"}
            </Button>
            {guardButtons}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Not now"
          title="Not now"
          onClick={() => dropDenial(denial.threadId, denial.ask.approvalId)}
          className="-my-0.5 size-7 flex-none text-text-tertiary"
        >
          <X aria-hidden className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

/** Every no with a reason in this chat, each offering to become a rule. */
export function DeniedOffers({
  threadId,
  actions,
}: {
  threadId: string;
  actions: DenialActions;
}): React.ReactElement | null {
  const denials = useDenials(threadId);
  if (denials.length === 0) return null;
  return (
    <div className="mt-2 flex flex-col">
      {denials.map((denial) => (
        <DeniedOffer
          key={denial.ask.approvalId}
          denial={denial}
          actions={actions}
        />
      ))}
    </div>
  );
}
