/**
 * A rule row's menu in Threads: what Harbor lets a person do with a rule, from
 * the chat where it showed up. Open (the rule's sheet), Edit, Wrong here and
 * Out of date (with a reason, filed against the guardrail made from the rule),
 * and Turn off everywhere (with Undo). Each one goes through the route the
 * rule's own sheet and the CLI use (`lib/api/rule-actions.ts`).
 *
 * A rule in a file (CLAUDE.md, AGENTS.md) only opens: its words are edited
 * where it is written, on Knowledge.
 */
import { useMemo, useState } from "react";

import {
  ArrowUpRight,
  CircleOff,
  Clock,
  MoreHorizontal,
  PencilLine,
  ThumbsDown,
} from "lucide-react";
import { useNavigate } from "react-router";
import { toast } from "sonner";

import { useKnowledgeItems } from "@/components/km/api";
import { KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { describeApiError } from "@/lib/api/error-message";
import { type Guardrail, useGuardrails } from "@/lib/api/guardrails";
import {
  DISPUTE_REASON_MAX,
  guardrailOfRule,
  type RuleComplaint,
  useDisputeRule,
  useEditRule,
  useTurnRule,
} from "@/lib/api/rule-actions";
import { rulePath } from "@/lib/constants/routes";
import { cn } from "@/lib/utils";

import { learningPath } from "./memory-preview";

/** The rule a menu acts on. */
export interface RuleRef {
  /** The Harbor rule's id; null for a rule in a file, which only opens. */
  conventionId: string | null;
  /** Its words as the row shows them. */
  text: string;
  /** Its item on Knowledge, when the page holds one. */
  itemId?: string | null;
}

/**
 * Where Open goes: the rule on Knowledge when the page holds it, else Harbor's
 * own sheet for the rule; null when neither is known.
 */
export function openPathOf(
  rule: Pick<RuleRef, "conventionId" | "itemId">,
  itemOf: ReadonlyMap<string, string>,
): string | null {
  const itemId =
    rule.itemId ??
    (rule.conventionId ? itemOf.get(`harbor:${rule.conventionId}`) : null);
  if (itemId) return learningPath(itemId);
  return rule.conventionId ? rulePath(rule.conventionId) : null;
}

/** Each Harbor item's id by its path (`harbor:<rule id>`). */
function useItemPaths(): Map<string, string> {
  const items = useKnowledgeItems();
  return useMemo(
    () =>
      new Map(
        (items.data ?? [])
          .filter((item) => item.source.kind === "harbor")
          .map((item) => [item.source.path, item.id]),
      ),
    [items.data],
  );
}

type Asking =
  | { kind: "edit" }
  | { kind: "complaint"; complaint: RuleComplaint; guardrail: Guardrail }
  | null;

const COMPLAINT_TITLE: Record<RuleComplaint, string> = {
  wrong: "Wrong here",
  "out-of-date": "Out of date",
};

/** The menu's lines; mounted only while it is open, so the guardrails are read then. */
function RuleMenuItems({
  rule,
  openPath,
  onAsk,
  onTurnOff,
}: {
  rule: RuleRef;
  openPath: string | null;
  onAsk: (asking: Asking) => void;
  onTurnOff: () => void;
}): React.ReactElement {
  const navigate = useNavigate();
  const guardrails = useGuardrails();
  const guardrail = rule.conventionId
    ? guardrailOfRule(guardrails.data, rule.conventionId)
    : null;
  return (
    <>
      {openPath && (
        <DropdownMenuItem
          onSelect={() => navigate(openPath)}
          className="gap-2 text-xs"
        >
          <ArrowUpRight aria-hidden className="size-3.5" />
          Open
        </DropdownMenuItem>
      )}
      {rule.conventionId && (
        <DropdownMenuItem
          onSelect={() => onAsk({ kind: "edit" })}
          className="gap-2 text-xs"
        >
          <PencilLine aria-hidden className="size-3.5" />
          Edit...
        </DropdownMenuItem>
      )}
      {guardrail && (
        <>
          <DropdownMenuItem
            onSelect={() =>
              onAsk({ kind: "complaint", complaint: "wrong", guardrail })
            }
            className="gap-2 text-xs"
          >
            <ThumbsDown aria-hidden className="size-3.5" />
            Wrong here...
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() =>
              onAsk({ kind: "complaint", complaint: "out-of-date", guardrail })
            }
            className="gap-2 text-xs"
          >
            <Clock aria-hidden className="size-3.5" />
            Out of date...
          </DropdownMenuItem>
        </>
      )}
      {rule.conventionId && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onTurnOff} className="gap-2 text-xs">
            <CircleOff aria-hidden className="size-3.5" />
            Turn off everywhere
          </DropdownMenuItem>
        </>
      )}
    </>
  );
}

/** The box a menu line asks for: the rule's new words, or why it is wrong. */
function RuleDialog({
  rule,
  asking,
  onClose,
}: {
  rule: RuleRef;
  asking: Exclude<Asking, null>;
  onClose: () => void;
}): React.ReactElement {
  const edit = useEditRule();
  const dispute = useDisputeRule();
  const [words, setWords] = useState(asking.kind === "edit" ? rule.text : "");
  const [error, setError] = useState<string | null>(null);
  const pending = edit.isPending || dispute.isPending;
  const trimmed = words.trim();
  const unchanged = asking.kind === "edit" && trimmed === rule.text.trim();
  const save = async (): Promise<void> => {
    if (!rule.conventionId || trimmed === "" || unchanged) return;
    setError(null);
    try {
      if (asking.kind === "edit") {
        await edit.mutateAsync({
          conventionId: rule.conventionId,
          text: trimmed,
        });
        toast.success(
          "Rule changed. Agents get the new words from their next session.",
        );
      } else {
        await dispute.mutateAsync({
          guardrail: asking.guardrail,
          complaint: asking.complaint,
          reason: trimmed,
        });
        toast.success(
          "Sent. It shows beside the rule's stops on Blocked commands.",
        );
      }
      onClose();
    } catch (err) {
      setError(
        describeApiError(
          err,
          asking.kind === "edit" ? "edit rule" : "dispute rule",
        ),
      );
    }
  };
  const title =
    asking.kind === "edit" ? "Edit rule" : COMPLAINT_TITLE[asking.complaint];
  return (
    <DialogContent className="max-w-md gap-3 p-5">
      <DialogHeader>
        <DialogTitle className="text-sm font-medium">{title}</DialogTitle>
        <DialogDescription className="text-xs text-text-tertiary">
          {asking.kind === "edit"
            ? "Every agent gets the new words from its next session."
            : `Say why, in a sentence. Harbor keeps it beside the rule for whoever looks after it. The rule stays as it is. "${rule.text}"`}
        </DialogDescription>
      </DialogHeader>
      <Textarea
        aria-label={asking.kind === "edit" ? "Rule" : "Why"}
        value={words}
        maxLength={asking.kind === "edit" ? undefined : DISPUTE_REASON_MAX}
        onChange={(event) => setWords(event.target.value)}
        placeholder={
          asking.kind === "edit" ? undefined : "The release branch allows this"
        }
        className="min-h-24 text-xs"
      />
      {error && (
        <p role="alert" className="text-xs text-status-danger">
          {error}
        </p>
      )}
      <DialogFooter>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onClose}
          className="text-xs"
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={pending || trimmed === "" || unchanged}
          onClick={() => void save()}
          className="text-xs"
        >
          {asking.kind === "edit"
            ? pending
              ? "Saving"
              : "Save"
            : pending
              ? "Sending"
              : "Send"}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

/** The row's "..." button and what it opens. Shows on the row's hover or focus. */
export function RuleMenu({
  rule,
  className,
}: {
  rule: RuleRef;
  className?: string;
}): React.ReactElement | null {
  const itemOf = useItemPaths();
  const turn = useTurnRule();
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState<Asking>(null);
  const openPath = openPathOf(rule, itemOf);
  if (!openPath && !rule.conventionId) return null;

  const turnOff = (): void => {
    const conventionId = rule.conventionId;
    if (!conventionId) return;
    turn.mutate(
      { conventionId, on: false },
      {
        onSuccess: () => {
          toast.success("Turned off. No agent gets it now.", {
            action: {
              label: "Undo",
              onClick: () =>
                turn.mutate(
                  { conventionId, on: true },
                  {
                    onError: (err) =>
                      toast.error(
                        `The rule is still off: ${describeApiError(err, "turn rule on")}`,
                      ),
                  },
                ),
            },
          });
        },
        onError: (err) =>
          toast.error(
            `The rule is still on: ${describeApiError(err, "turn rule off")}`,
          ),
      },
    );
  };

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Rule actions"
            className={cn(
              "size-6 flex-none rounded-md text-text-tertiary opacity-0 transition-opacity duration-press hover:text-text-primary focus-visible:opacity-100 group-hover/row:opacity-100 data-[state=open]:opacity-100 [&_svg]:size-3.5",
              KM_FOCUS,
              className,
            )}
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[200px]">
          {open && (
            <RuleMenuItems
              rule={rule}
              openPath={openPath}
              onAsk={setAsking}
              onTurnOff={turnOff}
            />
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog
        open={asking !== null}
        onOpenChange={(next) => {
          if (!next) setAsking(null);
        }}
      >
        {asking && (
          <RuleDialog
            key={asking.kind === "edit" ? "edit" : asking.complaint}
            rule={rule}
            asking={asking}
            onClose={() => setAsking(null)}
          />
        )}
      </Dialog>
    </>
  );
}
