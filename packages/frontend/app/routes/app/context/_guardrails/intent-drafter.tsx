/**
 * New guardrail, from a sentence.
 *
 * A one-line bar on the page, the draft in the side pane beside the list,
 * opened the way every pane opens (`km/side-pane.tsx`): the page renders
 * `useIntentDrafter`'s pane inside its list's `SidePaneLayout`. The person says what
 * agents must never do; the drafter answers with guardrails that catch it,
 * they tick the ones they keep, and each is saved observing. Nothing here
 * stops a call. The sentence is also saved as a knowledge rule by default, which
 * agents read before they act. A redraft dims the list rather than emptying
 * it, and the examples are the model's, and the panel says so.
 */
import { useCallback, useId, useRef, useState } from "react";

import { ChevronRight } from "lucide-react";
import { toast } from "sonner";

import { PANE_ACTION, PaneBody, PaneFooter } from "@/components/km/pane-frame";
import { SidePane } from "@/components/km/side-pane";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { toastError } from "@/lib/api/error-toast";
import {
  type GuardrailMatcher,
  type IntentDraft,
  type IntentDraftRule,
  useDraftFromIntent,
  useSaveIntentGuardrails,
} from "@/lib/api/guardrails";
import { KM_ONE, kmMany } from "@/lib/constants/km-names";
import { SENTENCE_RULE } from "@/lib/edition-copy";
import { cn } from "@/lib/utils";

import { DrawerSection } from "../_kb/drawer-chrome";

/** The server's bound (`MAX_GUARDRAIL_INTENT`). */
const MAX_INTENT = 500;

/** Under this, there is no sentence to draft from (the server's `min(8)`). */
const MIN_INTENT = 8;

/** The pane body's parts, stacked with room between them. */
const PANE_STACK = "flex flex-col gap-5";

/** Under this, there is no ask to redraft from (the server's `min(3)`). */
const MIN_FEEDBACK = 3;

/** Sentences to start from, one click each, so an empty field is not a blank page. */
const STARTERS = [
  "Never change AWS IAM",
  "Never force push to main",
  "Never delete a database",
  "Never publish to npm",
] as const;

type DraftedRules = Extract<IntentDraft, { outcome: "rules" }>;

type Describe = (matcher: GuardrailMatcher) => string;

const lineOf = (describe: Describe, rule: IntentDraftRule): string =>
  describe({ id: "", ...rule.matcher } as GuardrailMatcher);

/** One draft and its redrafts, as the bar and the panel share it. */
interface IntentDraftSession {
  draft: DraftedRules | null;
  failed: boolean;
  drafting: boolean;
  /** The sentence the shown draft answers; a redraft reuses it. */
  drafted: string;
  run: (sentence: string, feedback?: string) => void;
}

/**
 * The draft's state, kept in the bar, which never unmounts.
 *
 * The draft is not started from the panel's mount effect: React's dev mode
 * mounts a component twice, and the second mount re-subscribes
 * `useMutation`'s observer, which drops the mutation in flight. The draft
 * starts from the click instead.
 */
function useIntentDraft(describe: Describe): IntentDraftSession {
  const [drafted, setDrafted] = useState("");
  const [draft, setDraft] = useState<DraftedRules | null>(null);
  const [failed, setFailed] = useState(false);
  const drafting = useDraftFromIntent();

  const run = (sentence: string, feedback?: string) => {
    setFailed(false);
    // A new sentence starts over; a redraft keeps the list on screen.
    if (!feedback) setDraft(null);
    drafting.mutate(
      {
        intent: sentence,
        refine:
          feedback && draft
            ? {
                previous: draft.rules.map((rule) => lineOf(describe, rule)),
                feedback,
              }
            : undefined,
      },
      {
        onSuccess: (result) => {
          if (result.outcome === "failed") {
            setFailed(true);
            return;
          }
          setDrafted(sentence);
          setDraft(result);
        },
      },
    );
  };

  return { draft, failed, drafting: drafting.isPending, drafted, run };
}

/** The bar's field and the pane it opens, shared by the page's two places. */
export interface IntentDrafterState {
  /** What is typed in the bar. */
  intent: string;
  setIntent: (intent: string) => void;
  /** Drafts from a sentence and opens the pane on it. */
  ask: (sentence: string) => void;
  /** The pane, while it is open: the page puts it beside its list. */
  pane: React.ReactElement | null;
}

/**
 * The bar and its pane. The bar sits on top of the page and the pane opens
 * beside the list, so the page holds them both: it renders `IntentBar` with
 * this, and `pane` inside the list's `SidePaneLayout`.
 */
export function useIntentDrafter(describe: Describe): IntentDrafterState {
  const [intent, setIntent] = useState("");
  /** The sentence the open pane drafts from, and a count so each open is fresh. */
  const [asked, setAsked] = useState<{ sentence: string; n: number } | null>(
    null,
  );
  const [open, setOpen] = useState(false);
  const session = useIntentDraft(describe);
  const close = useCallback((): void => setOpen(false), []);

  const ask = (sentence: string): void => {
    if (sentence.trim().length < MIN_INTENT) return;
    session.run(sentence.trim());
    setAsked((previous) => ({
      sentence: sentence.trim(),
      n: (previous?.n ?? 0) + 1,
    }));
    setOpen(true);
  };

  const pane =
    open && asked ? (
      <SidePane
        label="Block by sentence"
        kind="Block by sentence"
        onClose={close}
      >
        <IntentDrafter
          key={asked.n}
          initialIntent={asked.sentence}
          session={session}
          describe={describe}
          onClose={close}
          onDone={() => {
            setOpen(false);
            setIntent("");
          }}
        />
      </SidePane>
    ) : null;

  return { intent, setIntent, ask, pane };
}

/**
 * The ask on the page: the first thing on it, in its own card.
 *
 * It has to read as "type here and Harbor answers": the question is the
 * heading, the field is the app's own field with a labelled button inside its
 * right end, and prompts under it ask in one click. No AI gradients.
 *
 * Drafting opens the side pane, which drafts at once from what was typed.
 */
export function IntentBar({
  drafter,
}: {
  /** The page's `useIntentDrafter`: the field, and the pane it opens. */
  drafter: IntentDrafterState;
}): React.ReactElement {
  const headingId = useId();
  const hintId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const { intent, setIntent, ask } = drafter;

  const canDraft = intent.trim().length >= MIN_INTENT;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5">
        <h2 id={headingId} className="text-sm font-medium text-text-primary">
          What should your agents never do?
        </h2>
        <p id={hintId} className="text-xs text-text-secondary">
          Say it in plain words. Harbor drafts the {kmMany("blocked")} that stop
          it, and you choose which to add.
        </p>
      </div>
      {/* The app's own field (`ui/input.tsx`: the `--input` edge, which every
          field here wears), filled one step lighter than the card so it reads
          as a field in Night, with a labelled button inside it. The button
          never goes grey: pressed on an empty field, it puts the caret there. */}
      <form
        className="relative"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canDraft) {
            inputRef.current?.focus();
            return;
          }
          ask(intent);
        }}
      >
        <Input
          ref={inputRef}
          value={intent}
          maxLength={MAX_INTENT}
          aria-labelledby={headingId}
          aria-describedby={hintId}
          onChange={(event) => setIntent(event.target.value)}
          placeholder="Type it here, e.g. never change anything in AWS IAM"
          className="h-8 bg-neutral-50 pl-3 pr-28 text-xs placeholder:text-text-tertiary md:text-xs"
        />
        {/* Filled: on this card, drafting is the one thing to press. */}
        <Button
          type="submit"
          variant="default"
          size="sm"
          className="absolute right-0.5 top-1/2 h-7 -translate-y-1/2 px-2.5 text-xs"
        >
          Draft rules
        </Button>
      </form>
      <div className="flex flex-wrap items-center gap-1.5">
        {STARTERS.map((starter) => (
          <Button
            key={starter}
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs font-normal text-text-secondary hover:text-text-primary"
            onClick={() => {
              setIntent(starter);
              ask(starter);
            }}
          >
            {starter}
          </Button>
        ))}
      </div>
    </section>
  );
}

/** The pane's contents. Exported for its tests; the page uses `useIntentDrafter`. */
export function IntentDrafter({
  initialIntent,
  session,
  describe,
  onClose,
  onDone,
}: {
  /** What was typed in the bar, as the panel's field starts. */
  initialIntent: string;
  /** The draft, owned by the bar (see `useIntentDraft`). */
  session: IntentDraftSession;
  describe: Describe;
  onClose: () => void;
  onDone: () => void;
}) {
  const inputId = useId();
  const [intent, setIntent] = useState(initialIntent);
  const { draft, failed, drafting, drafted, run } = session;

  const canDraft = intent.trim().length >= MIN_INTENT && !drafting;

  const sentence = (
    <>
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (canDraft) run(intent.trim());
        }}
      >
        <label
          htmlFor={inputId}
          className="text-sm font-medium text-text-primary"
        >
          What must agents never do?
        </label>
        <div className="flex items-center gap-2">
          <Input
            id={inputId}
            value={intent}
            maxLength={MAX_INTENT}
            onChange={(event) => setIntent(event.target.value)}
            placeholder="For example: never change AWS IAM"
            className="min-w-0 flex-1"
          />
          <Button
            type="submit"
            variant="secondary"
            disabled={!canDraft}
            aria-busy={drafting}
          >
            {drafting && !draft ? "Drafting…" : "Draft rules"}
          </Button>
        </div>
      </form>

      {failed ? (
        <p role="alert" className="text-xs text-text-secondary">
          The AI could not draft rules this time, so nothing changed. Try again
          in a moment, or add one by hand with New {KM_ONE.blocked}.
        </p>
      ) : null}

      {drafting && !draft ? <DraftingRows /> : null}
    </>
  );

  const lead = (
    <>
      <p className="text-xs leading-relaxed text-text-tertiary">
        Say what agents must never do. AI drafts the rules that catch it, and
        you pick the ones to keep.
      </p>
      {sentence}
    </>
  );

  return (
    <>
      {draft ? (
        <DraftReview
          key={JSON.stringify(draft.rules.map((rule) => rule.matcher))}
          sentence={lead}
          draft={draft}
          describe={describe}
          redrafting={drafting}
          onRedraft={(feedback) => run(drafted, feedback)}
          onDone={onDone}
          onClose={onClose}
        />
      ) : (
        <>
          <PaneBody className={PANE_STACK}>{lead}</PaneBody>
          <PaneFooter
            end={
              <>
                <Button
                  variant="ghost"
                  className={PANE_ACTION}
                  onClick={onClose}
                >
                  Cancel
                </Button>
                <Button variant="default" className={PANE_ACTION} disabled>
                  Add rules
                </Button>
              </>
            }
          />
        </>
      )}
    </>
  );
}

/** The list's place while the first draft is written, at its real row height. */
function DraftingRows() {
  return (
    <div role="status" aria-live="polite" className="flex flex-col gap-1">
      <span className="text-xs text-text-tertiary">
        Drafting rules. This takes a few seconds.
      </span>
      {[72, 60, 80, 54, 66].map((width) => (
        <div key={width} className="flex items-center gap-3 py-1.5">
          <Skeleton className="size-4 shrink-0 rounded-sm" />
          <Skeleton className="h-3" style={{ width: `${width}%` }} />
        </div>
      ))}
    </div>
  );
}

function DraftReview({
  sentence,
  draft,
  describe,
  redrafting,
  onRedraft,
  onDone,
  onClose,
}: {
  /** The sentence field, kept at the top so the person can start over. */
  sentence: React.ReactNode;
  draft: DraftedRules;
  describe: Describe;
  redrafting: boolean;
  onRedraft: (feedback: string) => void;
  onDone: () => void;
  onClose: () => void;
}) {
  const saveRuleId = useId();
  const feedbackId = useId();
  const [picked, setPicked] = useState<Set<number>>(
    () => new Set(draft.rules.map((_, index) => index)),
  );
  const [saveRule, setSaveRule] = useState(true);
  const [feedback, setFeedback] = useState("");
  const save = useSaveIntentGuardrails();

  const chosen = draft.rules.filter((_, index) => picked.has(index));
  const nothingChosen = chosen.length === 0 && !saveRule;
  const allPicked = picked.size === draft.rules.length;
  const busy = save.isPending || redrafting;
  const canRedraft = feedback.trim().length >= MIN_FEEDBACK && !busy;

  const toggle = (index: number, on: boolean) => {
    setPicked((previous) => {
      const next = new Set(previous);
      if (on) next.add(index);
      else next.delete(index);
      return next;
    });
  };

  const submit = () => {
    save.mutate(
      { rules: chosen, ruleText: saveRule ? draft.ruleText : null },
      {
        onSuccess: (result) => {
          if (result.failed.length > 0) {
            toastError(
              `${result.failed.length} not saved`,
              result.failed
                .map((item) => `${item.title}: ${item.message}`)
                .join("\n"),
            );
          }
          if (result.saved > 0 || result.conventionId) {
            toast.success(savedMessage(result.saved, result.conventionId));
            onDone();
          }
        },
      },
    );
  };

  return (
    <>
      <PaneBody className={PANE_STACK}>
        {sentence}

        <div
          aria-busy={redrafting}
          className={cn(
            "flex flex-col gap-5 text-xs transition-opacity duration-fast",
            redrafting && "opacity-50",
          )}
        >
          {draft.questions.length > 0 ? (
            <p className="rounded-lg bg-neutral-50 px-3 py-2 leading-relaxed text-text-secondary">
              <span className="text-text-primary">Check this: </span>
              {draft.questions.join(" ")}
            </p>
          ) : null}

          {draft.rules.length > 0 ? (
            <DrawerSection>
              <div className="flex items-center gap-3 text-text-tertiary">
                <span className="mr-auto">
                  {draft.rules.length === 1
                    ? "1 rule drafted"
                    : `${draft.rules.length} rules drafted`}
                </span>
                <button
                  type="button"
                  className="text-text-secondary hover:text-text-primary"
                  onClick={() =>
                    setPicked(
                      allPicked
                        ? new Set()
                        : new Set(draft.rules.map((_, index) => index)),
                    )
                  }
                >
                  {allPicked ? "Select none" : "Select all"}
                </button>
              </div>
              <ul className="-mx-2 flex flex-col">
                {draft.rules.map((rule, index) => (
                  <DraftedRuleRow
                    key={lineOf(describe, rule)}
                    rule={rule}
                    line={lineOf(describe, rule)}
                    checked={picked.has(index)}
                    onChange={(on) => toggle(index, on)}
                  />
                ))}
              </ul>
            </DrawerSection>
          ) : (
            <p className="leading-relaxed text-text-secondary">
              No command, file or tool pattern can catch this. Save it as a{" "}
              {SENTENCE_RULE}, and agents read it before they act.
            </p>
          )}

          <Collapsible className="text-text-secondary">
            <CollapsibleTrigger className="group flex items-center gap-1 hover:text-text-primary">
              <ChevronRight
                aria-hidden
                className="size-3 transition-transform duration-fast group-data-[state=open]:rotate-90"
              />
              What it lets through and what it misses
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-1 overflow-hidden pt-1.5 leading-relaxed data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
              {draft.wouldPass.length > 0 ? (
                <p>
                  <span className="text-text-primary">Lets through: </span>
                  {draft.wouldPass.map((call, index) => (
                    <span key={call}>
                      {index > 0 ? ", " : null}
                      <code className="font-mono">{call}</code>
                    </span>
                  ))}
                </p>
              ) : null}
              {draft.leftToTheRule ? (
                <p>
                  <span className="text-text-primary">
                    No pattern catches:{" "}
                  </span>
                  {draft.leftToTheRule} For these, the {SENTENCE_RULE} makes the
                  agent pause and ask.
                </p>
              ) : null}
              <p className="text-text-tertiary">
                Examples are written by AI. To see what a rule would have caught
                on your machine, run{" "}
                <code className="font-mono">harbor guardrail test</code>.
              </p>
            </CollapsibleContent>
          </Collapsible>

          <DrawerSection title="Not quite right?">
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (canRedraft) onRedraft(feedback.trim());
              }}
            >
              <label htmlFor={feedbackId} className="sr-only">
                What should change in this draft?
              </label>
              <Input
                id={feedbackId}
                value={feedback}
                maxLength={MAX_INTENT}
                onChange={(event) => setFeedback(event.target.value)}
                placeholder="Say what to change, e.g. focus on access keys"
                className="min-w-0 flex-1"
              />
              <Button
                type="submit"
                variant="secondary"
                disabled={!canRedraft}
                aria-busy={redrafting}
              >
                {redrafting ? "Redrafting…" : "Redraft"}
              </Button>
            </form>
          </DrawerSection>

          <DrawerSection>
            <div className="flex items-start gap-3">
              <Checkbox
                id={saveRuleId}
                checked={saveRule}
                onCheckedChange={(value) => setSaveRule(value === true)}
                className="mt-0.5"
              />
              <label
                htmlFor={saveRuleId}
                className="min-w-0 flex-1 leading-relaxed text-text-secondary"
              >
                <span className="text-text-primary">
                  Also save as a {SENTENCE_RULE}:{" "}
                </span>
                {draft.ruleText}
              </label>
            </div>
            <p className="text-text-tertiary">
              New rules watch first and stop nothing until you switch them on.
            </p>
          </DrawerSection>
        </div>
      </PaneBody>

      <PaneFooter
        end={
          <>
            <Button
              variant="ghost"
              className={PANE_ACTION}
              onClick={onClose}
              disabled={save.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="default"
              className={PANE_ACTION}
              onClick={submit}
              disabled={nothingChosen || busy}
              aria-busy={save.isPending}
            >
              {save.isPending ? "Adding…" : addLabel(chosen.length, saveRule)}
            </Button>
          </>
        }
      />
    </>
  );
}

/** One rule: the tick, the pattern, and what it catches under it, faint. */
function DraftedRuleRow({
  rule,
  line,
  checked,
  onChange,
}: {
  rule: IntentDraftRule;
  line: string;
  checked: boolean;
  onChange: (on: boolean) => void;
}) {
  const id = useId();
  const examples =
    rule.wouldStop.length > 0 ? `\nStops: ${rule.wouldStop.join(", ")}` : "";
  return (
    <li className="flex items-start gap-3 rounded-md px-2 py-1.5 hover:bg-neutral-100">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(value) => onChange(value === true)}
        className="mt-px"
      />
      <label
        htmlFor={id}
        className="flex min-w-0 flex-1 flex-col gap-0.5"
        title={`${rule.reason}${examples}`}
      >
        <span className="break-all font-mono text-text-primary">{line}</span>
        <span className="truncate text-text-tertiary">{rule.reason}</span>
      </label>
    </li>
  );
}

function addLabel(rules: number, saveRule: boolean): string {
  if (rules === 0) return saveRule ? `Save ${SENTENCE_RULE}` : "Add rules";
  return rules === 1 ? "Add 1 rule" : `Add ${rules} rules`;
}

function savedMessage(saved: number, conventionId: string | null): string {
  const rules =
    saved === 0 ? null : saved === 1 ? "Added 1 rule" : `Added ${saved} rules`;
  if (rules && conventionId) {
    return `${rules} and the ${SENTENCE_RULE}. They watch first and stop nothing.`;
  }
  if (rules) return `${rules}. They watch first and stop nothing.`;
  return `Saved the ${SENTENCE_RULE}. Agents read it before they act.`;
}
