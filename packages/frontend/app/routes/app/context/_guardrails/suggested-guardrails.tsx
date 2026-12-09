/**
 * What the workspace's own work asks for: the rules read for commands, and the
 * "Not for us" that stops one being offered.
 *
 * Never from what anybody ran. A workspace suggestion comes from a rule the
 * workspace holds, or a deny list or script a repo commits. A ready-made one fits a
 * tool the repos use, and says so. The suggestions show as the library's
 * "Suggested for you" group (`library.tsx`).
 */
import { useEffect, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import {
  type GuardrailSuggestion,
  type SuggestionList,
  useDismissSuggestion,
  useDraftSuggestions,
  useGuardrailDraftsAvailable,
  useGuardrailSuggestions,
} from "@/lib/api/guardrails";
import { NOT_A_FIT, NOT_A_FIT_AFTER, OWN_RULES } from "@/lib/edition-copy";

/**
 * Read the workspace's rules for commands, a batch per call, while there are rules
 * left and each pass reads at least one.
 */
function useDraftingPass(undrafted: number | undefined): {
  reading: boolean;
  failed: boolean;
} {
  const draft = useDraftSuggestions();
  const [stopped, setStopped] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (stopped || draft.isPending || !undrafted) return;
    draft.mutate(undefined, {
      onSuccess: (result) => {
        // A pass that read nothing (every call failed) would loop forever.
        if (result.drafted === 0) {
          setStopped(true);
          if (result.remaining > 0) setFailed(true);
        }
      },
      onError: () => {
        setStopped(true);
        setFailed(true);
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `draft` is a new object every render; its pending flag is the dependency.
  }, [undrafted, stopped, draft.isPending]);

  return { reading: !stopped && !!undrafted, failed };
}

/** The suggestions, and whether the workspace's rules are still being read for more. */
export interface SuggestionFeed {
  /** Undefined until the first answer: the page waits rather than guessing. */
  readonly data: SuggestionList | undefined;
  readonly reading: boolean;
  readonly failed: boolean;
}

export function useSuggestionFeed(): SuggestionFeed {
  const { data } = useGuardrailSuggestions();
  const { reading, failed } = useDraftingPass(data?.undrafted);
  return { data, reading, failed };
}

/**
 * "Not for us", with room to say why.
 *
 * A dialog rather than a box that opens inside the row: the reason becomes
 * a proposed rule in Review, which is a second consequence worth one sentence
 * before anybody presses it.
 */
export function DismissDialog({
  suggestion,
  onOpenChange,
}: {
  suggestion: GuardrailSuggestion;
  onOpenChange: (open: boolean) => void;
}) {
  const dismiss = useDismissSuggestion();
  const [note, setNote] = useState("");
  const noteId = useId();

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{NOT_A_FIT}</DialogTitle>
          <DialogDescription>
            Harbor stops suggesting{" "}
            <code className="font-mono text-text-primary">
              {suggestion.command}
            </code>
            . If you say why, the reason goes to Review as a suggestion, so your
            agents learn it too.
          </DialogDescription>
        </DialogHeader>
        <form
          id={noteId}
          onSubmit={(event) => {
            event.preventDefault();
            const reason = note.trim();
            dismiss.mutate(
              { key: suggestion.key, note: reason === "" ? null : reason },
              { onSuccess: () => onOpenChange(false) },
            );
          }}
        >
          <Textarea
            value={note}
            maxLength={500}
            rows={3}
            onChange={(event) => setNote(event.target.value)}
            aria-label={`Why ${suggestion.command}${NOT_A_FIT_AFTER}`}
            placeholder="Why not? Optional."
          />
        </form>
        <DialogFooter className="gap-2">
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="default"
            type="submit"
            form={noteId}
            disabled={dismiss.isPending}
          >
            {dismiss.isPending ? "Saving…" : "Don't suggest it"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * While the workspace's rules are being read for commands, or after a pass failed.
 * Renders nothing otherwise.
 */
export function DraftingNote({ feed }: { feed: SuggestionFeed }) {
  const undrafted = feed.data?.undrafted ?? 0;
  const canRead = useGuardrailDraftsAvailable();
  if (feed.reading) {
    return (
      <p className="text-xs text-text-tertiary" role="status">
        Reading {undrafted} of {OWN_RULES} for commands to stop…
      </p>
    );
  }
  if (feed.failed && undrafted > 0 && !canRead) {
    // The usual cause on a local Harbor (proof, 2026-12-07): reading a rule
    // for a command needs an OpenAI key, and none was given. Said as the
    // optional extra it is: "needs an OpenAI key" alone read as a bill to pay
    // before Blocked commands works (annoyed-user, 12-07).
    return (
      <p className="text-xs text-text-tertiary" role="status">
        Optional: with your own OpenAI key, Harbor also reads your rules and
        suggests commands to block. Everything else here works without one. To
        add a key, run harbor local keys.
      </p>
    );
  }
  if (feed.failed && undrafted > 0) {
    return (
      <p className="text-xs text-text-tertiary" role="status">
        {undrafted} {undrafted === 1 ? "rule" : "rules"} could not be read for a
        command. They are tried again on your next visit.
      </p>
    );
  }
  return null;
}
