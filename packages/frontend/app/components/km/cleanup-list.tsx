/**
 * "Worth cleaning up": the open plugin cards (`plugin-unused`), costliest
 * first as the server ranks them. Shown on Skills and Tools, so what a plugin
 * costs is said where its skills and its pages are seen.
 *
 * It is the first group of the page's list, drawn as every other group is
 * (`ListGroupHead`, 44px hairline rows from the page's gutter), not a card.
 *
 * On Skills (`inPlace`) Review opens the card's choices under its line, so
 * the plugin is turned off or kept without leaving the page: a first-time
 * user lost Skills when Review took them to Overview (fresh-eyes F9,
 * 2026-12-07). Elsewhere each line links to its card in Overview. Either way
 * the decision is the card's own, with History and Undo.
 */
import { useState } from "react";

import { ArrowRight, ChevronRight, Plug } from "lucide-react";
import { Link } from "react-router";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { toastApiError, toastError } from "@/lib/api/error-toast";
import type { Finding, FindingOption } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

import { CancelledError, DecisionError, useApplyDecision } from "./api";
import { harborBridge, OPEN_IN_APP, OPEN_IN_APP_HINT } from "./bridge";
import { LockedHint } from "./locked-hint";
import { optionWritesFiles } from "./model";
import { LIST_ROW, ListGroupHead, PAGE_GUTTER } from "./page-frame";
import { KM_FOCUS } from "./parts";
import { needsPath } from "./paths";
import {
  DECISION_TOAST_SPOT,
  statusOf,
  undoLastDecision,
  useDecisions,
} from "./session-store";
import { cleanupCards } from "./skills";

/** One suggestion: a list row whose whole width opens it. */
const ROW = cn(
  LIST_ROW,
  PAGE_GUTTER,
  "flex w-full items-center gap-3 text-left",
);
/** The row's action, at its right end. */
const REVIEW = "flex flex-none items-center gap-1 text-xs text-text-secondary";

export function CleanupList({
  findings,
  inPlace = false,
}: {
  findings: readonly Finding[];
  /** Review opens the card's choices here instead of linking to Overview. */
  inPlace?: boolean;
}): React.ReactElement | null {
  const done = useDecisions((s) => s.done);
  const [openId, setOpenId] = useState<string | null>(null);
  const cards = cleanupCards(findings, (f) => statusOf(f, done) === "open");
  if (cards.length === 0) return null;
  return (
    <section aria-label="Worth cleaning up" data-testid="cleanup-list">
      <ListGroupHead label="Worth cleaning up" count={cards.length} />
      <ul>
        {cards.map((card) => (
          <li key={card.id}>
            {inPlace ? (
              <ReviewHere
                card={card}
                open={openId === card.id}
                onToggle={() => setOpenId(openId === card.id ? null : card.id)}
              />
            ) : (
              <Link to={needsPath(card.id)} className={cn(KM_FOCUS, ROW)}>
                <CardLine card={card} />
                <span className={REVIEW}>
                  Review
                  <ArrowRight aria-hidden className="size-3" />
                </span>
              </Link>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The one-line fact, not the card's two-sentence question: the card says the rest. */
function CardLine({ card }: { card: Finding }): React.ReactElement {
  return (
    <>
      <Plug aria-hidden className="size-3.5 flex-none text-text-tertiary" />
      <span
        title={card.question}
        className="min-w-0 flex-1 truncate text-text-primary"
      >
        {card.short}
      </span>
    </>
  );
}

/** A suggestion decided on the page: Review opens its choices under its row. */
function ReviewHere({
  card,
  open,
  onToggle,
}: {
  card: Finding;
  open: boolean;
  onToggle: () => void;
}): React.ReactElement {
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className={cn(KM_FOCUS, ROW)}
      >
        <CardLine card={card} />
        <span className={REVIEW}>
          Review
          <ChevronRight
            aria-hidden
            className={cn(
              "size-3 transition-transform duration-fast",
              open && "rotate-90",
            )}
          />
        </span>
      </button>
      {open && <CardChoices card={card} />}
    </>
  );
}

/** The card's question and its choices, each applied as Overview applies it. */
function CardChoices({ card }: { card: Finding }): React.ReactElement {
  const apply = useApplyDecision();
  const markDone = useDecisions((s) => s.markDone);
  const inApp = harborBridge() !== null;

  const choose = (option: FindingOption): void => {
    if (apply.isPending) return;
    if (!inApp && optionWritesFiles(option)) {
      toastError(OPEN_IN_APP, OPEN_IN_APP_HINT);
      return;
    }
    apply.mutate(
      { finding: card, option },
      {
        onSuccess: (outcome) => {
          markDone({
            findingId: card.id,
            historyId: outcome.historyId,
            label: option.label,
            wroteFiles: outcome.wroteFiles,
          });
          toast.success(option.label, {
            ...DECISION_TOAST_SPOT,
            description: option.detail,
            action: {
              label: "Undo",
              onClick: () => void undoLastDecision(),
            },
          });
        },
        onError: (error) => {
          // Cancel in the diff dialog is the person's choice: no error toast.
          if (error instanceof CancelledError) return;
          if (error instanceof DecisionError) {
            toastError("Nothing was changed", error.message);
            return;
          }
          toastApiError("Nothing was changed", error, "km cleanup in place");
        },
      },
    );
  };

  return (
    <div
      className={cn(PAGE_GUTTER, "grid gap-2 border-b border-border/70 py-3")}
      role="group"
      aria-label="Choices"
    >
      <p className="text-sm leading-5 text-text-secondary">{card.question}</p>
      <div className="flex flex-wrap gap-2">
        {card.options.map((option) => {
          const locked = !inApp && optionWritesFiles(option);
          return (
            <LockedHint key={option.id} locked={locked}>
              <Button
                size="sm"
                // The suggested choice is the one recommended step.
                variant={option.suggested ? "default" : "outline"}
                className="h-7 px-2.5 text-xs"
                title={locked ? undefined : option.detail}
                disabled={locked || apply.isPending}
                aria-busy={apply.isPending || undefined}
                onClick={() => choose(option)}
              >
                {option.label}
              </Button>
            </LockedHint>
          );
        })}
      </div>
    </div>
  );
}
