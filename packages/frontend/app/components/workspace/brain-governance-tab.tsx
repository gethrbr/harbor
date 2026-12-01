/**
 * Brain governance.
 *
 * `PUT /agent-settings` accepts more fields than this page writes. It writes
 * only `kgAutoMode` (how captures flow into memory). A stored `reviewPolicy`
 * of `all` reads as Manual, and every save writes `high_risk`, which clears it.
 *
 * Whoever may manage the workspace. A person's own captures are protected by invariants, not settings: a
 * capture nothing places inside the company always waits for a human
 * (`qualify-learning.decideAutoInsert`), and a rule that replaces a live one
 * leaves a Restore on Knowledge.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { AlertTriangle } from "lucide-react";
import { toast } from "sonner";

import {
  CONVENTION_KIND_HINT,
  CORRECTOR,
  CORRECTOR_POSSESSIVE,
  FACTS_LABEL,
  FACTS_NOUN,
  FACT_NOUN,
  POLICY_READERS_NOTE,
} from "@/lib/edition-copy";

import {
  LEARNING_KINDS,
  useAgentSettings,
  useUnusedRetirePreview,
  useUpdateAgentSettings,
  type AgentSettings,
  type HoldReasonInfo,
  type KgAutoMode,
  type LearningKind,
  type ReviewPolicy,
  type UnusedRetireDays,
  type UnusedRetirePreview,
} from "../../lib/api/workspace-agent-settings";
import {
  SettingsSection,
  SettingsBlock,
  SettingsSkeleton,
} from "../../routes/app/settings/_components/settings-primitives";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Switch } from "../ui/switch";

interface BrainGovernanceTabProps {
  workspaceId: string;
}

/**
 * The one mode a stored pair of settings behaves as. `reviewPolicy: 'all'`
 * holds every capture in every mode, so it is Manual; `none` and `high_risk`
 * behave alike. A workspace stored as Hybrid + all opens on Manual.
 */
function effectiveMode(settings: {
  kgAutoMode: KgAutoMode;
  reviewPolicy: ReviewPolicy;
}): KgAutoMode {
  return settings.reviewPolicy === "all" ? "manual" : settings.kgAutoMode;
}

/*
 * These hints are a promise about `qualify-learning.decideAutoInsert`, so they
 * only say what each mode adds. What still waits is not written here:
 * `HeldInMode` lists it from the server's own list (`lib/kg/capture-policy.ts`),
 * the one every held row stores its reason from.
 */
const KG_AUTO_MODE_OPTIONS: ReadonlyArray<{
  value: KgAutoMode;
  label: string;
  hint: string;
}> = [
  {
    value: "manual",
    label: "Manual",
    hint: "Everything waits for review.",
  },
  {
    value: "hybrid",
    label: "Hybrid",
    hint: `Adds rules, gotchas, patterns and ${FACTS_NOUN} on its own.`,
  },
  {
    value: "auto",
    label: "Auto",
    hint: "Also adds agent-instruction files on its own.",
  },
];

/**
 * What happens to everything that does not wait, said once under the list.
 */
const GOES_LIVE_NOTE =
  "Everything else goes live on its own, marked as not yet reviewed. An agent's newer rule replaces a live rule it reverses when its author wrote that rule or curates its Space, and Knowledge keeps a Restore. A connected source never replaces one on its own.";

/**
 * What still waits for review in the chosen mode, from the server's list.
 * Manual holds everything, so it lists nothing; the `manual` reason is the
 * mode itself, so no other mode lists it either.
 */
function HeldInMode({
  mode,
  reasons,
}: {
  mode: KgAutoMode;
  reasons: readonly HoldReasonInfo[] | undefined;
}) {
  const held =
    mode === "manual"
      ? []
      : (reasons ?? []).filter(
          (reason) => reason.id !== "manual" && reason.modes.includes(mode),
        );
  return (
    <div className="space-y-1.5 text-xs text-muted-foreground">
      {held.length > 0 && (
        <>
          <p>Whatever else, a capture waits for review when:</p>
          <ul className="list-disc space-y-0.5 pl-4">
            {held.map((reason) => (
              <li key={reason.id}>{reason.sentence}</li>
            ))}
          </ul>
        </>
      )}
      {mode !== "manual" && <p>{GOES_LIVE_NOTE}</p>}
    </div>
  );
}

/**
 * the third policy.
 *
 * The Select is over strings because `PolicyField` is, so "never" is the wire
 * form of `null`. That mapping lives in `toDays` / `fromDays` below and nowhere
 * else: `null` is a decision ("Never"), and `undefined` would mean "the client
 * did not send it", which is a different request.
 *
 * There is no free-text number. 60 is a floor: a release-procedure rule is
 * correctly silent most weeks. Three options also keep the preview copy and the
 * sweep to three tested cases.
 */
const RETIRE_NEVER = "never";

type RetireOption = typeof RETIRE_NEVER | "60" | "90" | "180";

const UNUSED_RETIRE_OPTIONS: ReadonlyArray<{
  value: RetireOption;
  label: string;
  hint: string;
}> = [
  {
    value: RETIRE_NEVER,
    label: "Never",
    hint: "Unused rules are suggested in Review instead of archived.",
  },
  { value: "60", label: "After 60 days", hint: "For rules that change often." },
  { value: "90", label: "After 90 days", hint: "A quarter without use." },
  {
    value: "180",
    label: "After 180 days",
    hint: "Only rules that have been silent for half a year.",
  },
];

const toDays = (option: RetireOption): UnusedRetireDays | null =>
  option === RETIRE_NEVER ? null : (Number(option) as UnusedRetireDays);

const fromDays = (days: UnusedRetireDays | null): RetireOption =>
  days === null ? RETIRE_NEVER : (String(days) as RetireOption);

/**
 * What the weekly sweep (`unused-rule-retirement.job.ts`, Sundays 05:10 UTC)
 * does. The run is capped, so turning this on with a backlog does not empty
 * the library at once, and the longest-silent rules go first.
 */
const SWEEP_CADENCE_NOTE =
  "Runs every Sunday. The rules quiet longest go first, and each run is capped, so a backlog clears over several weeks. If the count jumps sharply in one week, that run archives nothing: a jump like that usually means something stopped sending rules to agents, not that the rules went stale.";

const formatDay = (iso: string): string =>
  new Date(iso).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });

// The route guard (`WithActiveWorkspace`) is the manage gate, so there is no
// access check in this component.
export function BrainGovernanceTab({ workspaceId }: BrainGovernanceTabProps) {
  const {
    data: settings,
    isLoading,
    isError,
    refetch,
  } = useAgentSettings(workspaceId);
  const updateSettings = useUpdateAgentSettings(workspaceId);

  const [kgAutoMode, setKgAutoMode] = useState<KgAutoMode>("manual");
  const [learnFromCorrections, setLearnFromCorrections] = useState(true);
  const [retireOption, setRetireOption] = useState<RetireOption>(RETIRE_NEVER);
  const [exemptKinds, setExemptKinds] = useState<LearningKind[]>([]);
  const [initialized, setInitialized] = useState(false);
  // The window in force while a sharper one waits on its confirmation: Cancel
  // puts the Select back here. `null` while no confirmation is open.
  const [revertTo, setRevertTo] = useState<RetireOption | null>(null);

  // Saves still on the wire. The screen is re-read from the server only when
  // this is zero: while any save is out, its optimistic value is the newest
  // thing the person did and a refetch would flash the older one back.
  const savesInFlight = useRef(0);
  // An open confirmation shows a sharper window the server does not hold yet;
  // a re-sync then would close the question by overwriting it.
  const confirming = revertTo !== null;
  const confirmingRef = useRef(confirming);
  confirmingRef.current = confirming;

  const syncFrom = useCallback((server: AgentSettings): void => {
    setKgAutoMode(effectiveMode(server));
    setLearnFromCorrections(server.learnFromCorrections ?? true);
    setRetireOption(fromDays(server.unusedRuleRetireDays));
    setExemptKinds(server.unusedRuleRetireExemptKinds);
  }, []);

  // Not only the first read: a change made in another tab, or by another
  // person, reaches the screen on the next fetch once nothing is pending here.
  useEffect(() => {
    if (!settings) return;
    if (initialized && (savesInFlight.current > 0 || confirming)) return;
    syncFrom(settings);
    setInitialized(true);
  }, [settings, initialized, confirming, syncFrom]);

  const retireDays = toDays(retireOption);
  // The count shown must match the policy on screen: the saved policy, or the
  // sharper window a confirmation is asking about.
  const preview = useUnusedRetirePreview(workspaceId, retireDays, exemptKinds);

  if (isLoading) return <Loading />;

  /**
   * Without this the form would render on a failed read with its local
   * defaults (Manual, Nothing, Never), so someone with manage rights could read "Manual" off a
   * workspace that is really on Hybrid, and `dirty` is false without
   * `settings` so Save could never light up to correct it.
   *
   * `!settings` as well as `isError`: either way the values below would be
   * invented rather than served.
   */
  if (isError || !settings) {
    return (
      <div
        className="flex items-start gap-2 py-6 text-sm text-status-warning"
        data-testid="brain-governance-read-failed"
      >
        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
        <div className="space-y-3">
          <p>
            This workspace&apos;s governance could not be read. Nothing is shown
            rather than a default that would misname the policy your captures
            are actually running under.
          </p>
          <Button onClick={() => void refetch()} size="sm" variant="secondary">
            Try again
          </Button>
        </div>
      </div>
    );
  }

  /**
   * Each dial saves the moment it changes and says what is now true. A failed
   * save puts the control back; the hook's toast says why.
   *
   * Only the changed field is sent (the endpoint is a partial upsert), so two
   * quick changes cannot overwrite each other with stale values. `high_risk`
   * rides with the mode only: it clears a stored `all` that would otherwise
   * override the mode, and sent with another field it would turn Manual into
   * Hybrid. When the last save settles, the form is re-read from the server.
   */
  const commit = async (
    patch: {
      kgAutoMode?: KgAutoMode;
      learnFromCorrections?: boolean;
      unusedRuleRetireDays?: UnusedRetireDays | null;
      unusedRuleRetireExemptKinds?: LearningKind[];
    },
    saved: string,
    undo: () => void,
  ): Promise<void> => {
    savesInFlight.current += 1;
    try {
      await updateSettings.mutateAsync(
        patch.kgAutoMode === undefined
          ? patch
          : { reviewPolicy: "high_risk", ...patch },
      );
      toast.success(saved);
    } catch {
      undo();
    } finally {
      savesInFlight.current -= 1;
      if (savesInFlight.current === 0) {
        const fresh = await refetch();
        if (
          fresh.data &&
          savesInFlight.current === 0 &&
          !confirmingRef.current
        ) {
          syncFrom(fresh.data);
        }
      }
    }
  };

  const chooseMode = (next: KgAutoMode): void => {
    const previous = kgAutoMode;
    setKgAutoMode(next);
    void commit(
      { kgAutoMode: next },
      `Capture mode set to ${modeLabel(next)}.`,
      () => setKgAutoMode(previous),
    );
  };

  // whether a person's correction to their agent is read
  // for the rule in it. The toggle flips at once and comes back on failure,
  // the way the mode select does.
  const chooseLearnFromCorrections = (next: boolean): void => {
    const previous = learnFromCorrections;
    setLearnFromCorrections(next);
    void commit(
      { learnFromCorrections: next },
      next
        ? "Corrections are read for rules again."
        : "Corrections are no longer read.",
      () => setLearnFromCorrections(previous),
    );
  };

  /*
   * Confirm every move that makes the policy bite harder (Never to a window,
   * or a window to a shorter one), since each can archive rules nobody looked
   * at. Cancel puts the Select back.
   */
  const chooseRetire = (next: RetireOption): void => {
    const previous = retireOption;
    const previousDays = toDays(previous);
    const nextDays = toDays(next);
    setRetireOption(next);
    if (
      nextDays !== null &&
      (previousDays === null || nextDays < previousDays)
    ) {
      setRevertTo(previous);
      return;
    }
    void commit({ unusedRuleRetireDays: nextDays }, retireSaved(nextDays), () =>
      setRetireOption(previous),
    );
  };

  const toggleKind = (kind: LearningKind): void => {
    const exempting = !exemptKinds.includes(kind);
    const flip = (current: LearningKind[]): LearningKind[] =>
      current.includes(kind)
        ? current.filter((existing) => existing !== kind)
        : [...current, kind];
    const next = flip(exemptKinds);
    setExemptKinds(next);
    void commit(
      { unusedRuleRetireExemptKinds: next },
      exempting
        ? `${KIND_LABELS[kind]} are never archived.`
        : `${KIND_LABELS[kind]} can be archived again.`,
      // Undo only this kind, so a tick made while this one was in flight
      // survives its failure.
      () =>
        setExemptKinds((current) =>
          current.includes(kind) === exempting ? flip(current) : current,
        ),
    );
  };

  return (
    <>
      <SettingsSection title="Capture mode">
        <SettingsBlock>
          <PolicyField
            label="How captures flow into memory"
            description="How Harbor handles new rules proposed by an agent or a source."
            options={KG_AUTO_MODE_OPTIONS}
            value={kgAutoMode}
            onChange={chooseMode}
          />
          <HeldInMode mode={kgAutoMode} reasons={settings?.holdReasons} />
        </SettingsBlock>

        <SettingsBlock>
          <div
            className="flex items-start justify-between gap-6"
            data-testid="learn-from-corrections"
          >
            <div className="space-y-1">
              <p className="text-sm font-medium">Learn from corrections</p>
              <p className="text-xs text-muted-foreground">
                When {CORRECTOR} corrects their agent, Harbor reads the
                correction with the agent&apos;s last answer and writes the rule
                they meant. It goes live on trial at once; in Manual it waits in
                Review, in {CORRECTOR_POSSESSIVE} own words.
              </p>
            </div>
            <Switch
              aria-label="Learn from corrections"
              checked={learnFromCorrections}
              onCheckedChange={chooseLearnFromCorrections}
            />
          </div>
        </SettingsBlock>

        {/* Read "it" as the POLICY, not this page. It said "Everyone in
            this workspace can see these" while people had a read-only view
            here; that view is gone (the workspace settings group is uniformly
            whoever may manage the workspace), so the honest statement is about REACH: the dial
            governs every person's shared captures whether or not they can open
            the screen that sets it. */}
        <SettingsBlock>
          <p className="text-xs text-muted-foreground">
            It applies to every capture in the workspace, from agents and from
            sources.{POLICY_READERS_NOTE}
          </p>
        </SettingsBlock>
      </SettingsSection>

      <SettingsSection title="Unused rules">
        <SettingsBlock>
          {/* "Archive" is the status a rule lands in and the word the drawers
              and the bulk bar use. */}
          <PolicyField
            label="Archive rules agents don’t use"
            description="A rule no agent has been sent in this long is archived: agents stop getting it, nothing is deleted, and anyone can restore it from Knowledge."
            options={UNUSED_RETIRE_OPTIONS}
            value={retireOption}
            onChange={chooseRetire}
          />
          {retireDays !== null && (
            <RetirePreviewLine
              days={retireDays}
              preview={preview.data}
              failed={preview.isError}
            />
          )}
          {retireDays !== null && (
            <ExemptKindsField value={exemptKinds} onToggle={toggleKind} />
          )}
          {retireDays !== null && (
            <p className="text-xs text-muted-foreground">
              {SWEEP_CADENCE_NOTE}
            </p>
          )}
          {/* When the policy was set. Read from the saved settings,
              not the dropdown, so it does not follow a window still waiting
              on its confirmation. */}
          {settings?.unusedRuleRetireDays !== null &&
            settings?.unusedRuleRetireSetAt && (
              <p className="text-xs text-muted-foreground">
                {`Set on ${formatDay(settings.unusedRuleRetireSetAt)}.`}
              </p>
            )}
        </SettingsBlock>
      </SettingsSection>

      <EnableRetirementDialog
        isOpen={revertTo !== null}
        days={retireDays}
        previousDays={revertTo === null ? null : toDays(revertTo)}
        preview={preview.data}
        previewFailed={preview.isError}
        pending={updateSettings.isPending}
        onCancel={() => {
          if (revertTo !== null) setRetireOption(revertTo);
          setRevertTo(null);
        }}
        onConfirm={() => {
          const previous = revertTo ?? RETIRE_NEVER;
          setRevertTo(null);
          void commit(
            { unusedRuleRetireDays: retireDays },
            retireSaved(retireDays),
            () => setRetireOption(previous),
          );
        }}
      />
    </>
  );
}

/** The capture mode's display name, for the toast that says it saved. */
function modeLabel(mode: KgAutoMode): string {
  return (
    KG_AUTO_MODE_OPTIONS.find((option) => option.value === mode)?.label ?? mode
  );
}

/** What is true once the archive window saved. */
function retireSaved(days: UnusedRetireDays | null): string {
  return days === null
    ? "Unused rules are never archived."
    : `Unused rules are archived after ${days} days.`;
}

/**
 * The sentence under the Select. It has four shapes. A workspace whose serve
 * record is younger than the window cannot answer the question, and saying so
 * is better than a zero someone with manage rights would read as "nothing to clean up".
 *
 * `measured: false` also covers a stalled nightly roll-up, so the copy names
 * the date the record reaches the window rather than promising it will.
 * A failed request is its own shape and must not claim the record is too young.
 */
function RetirePreviewLine({
  days,
  preview,
  failed,
}: {
  days: UnusedRetireDays;
  preview: UnusedRetirePreview | undefined;
  failed: boolean;
}) {
  const [showRules, setShowRules] = useState(false);

  if (!preview) {
    return (
      <p className="text-xs text-muted-foreground">
        {failed
          ? `We could not check what ${days} days would archive just now.`
          : `Checking what ${days} days would archive…`}
      </p>
    );
  }

  if (!preview.measured) {
    return (
      <p className="text-xs text-muted-foreground">
        {preview.trackingSince
          ? `We started recording which rules reach agents on ${formatDay(preview.trackingSince)}.`
          : "We have not started recording which rules reach agents in this workspace yet."}{" "}
        {preview.availableFrom
          ? `${days} days is available from ${formatDay(preview.availableFrom)}.`
          : `Nothing can be archived until ${days} days of that record exist.`}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs text-muted-foreground">
        At {days} days, <strong>{preview.eligibleCount}</strong>{" "}
        {preview.eligibleCount === 1 ? "rule" : "rules"} would be archived.{" "}
        {/* The per-run cap, named so the person sees how fast the backlog
            clears. Shown only when the cap binds, so a workspace under it
            reads one clean sentence. */}
        {preview.eligibleCount > preview.perRunCap &&
          `The first run takes the ${preview.perRunCap} that have been quiet longest. `}
        {preview.exemptCount} of your {preview.activeRules} live rules are
        exempt: pinned, bound to a guardrail, written to disk by{" "}
        <code className="font-mono text-xs">harbor sync</code>, or used since.{" "}
        {preview.eligibleCount > 0 && (
          <button
            type="button"
            className="font-medium text-foreground underline-offset-2 hover:underline"
            onClick={() => setShowRules((open) => !open)}
          >
            {showRules ? "Hide them" : "See them"}
          </button>
        )}
      </p>
      {showRules && (
        <ul className="flex max-h-64 flex-col gap-1 overflow-y-auto rounded-md border border-border p-2">
          {preview.rules.map((rule) => (
            <li key={`${rule.kind}:${rule.id}`} className="text-xs">
              <span className="text-foreground">{rule.label}</span>{" "}
              <span className="text-muted-foreground">
                ·{" "}
                {rule.lastServedAt
                  ? `last sent ${formatDay(rule.lastServedAt)}`
                  : "never sent since we started recording"}
              </span>
            </li>
          ))}
          {preview.rulesTruncated && (
            <li className="text-xs text-muted-foreground">
              …and {preview.eligibleCount - preview.rules.length} more.
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

/**
 * The count, stated as a fact rather than asking "are you sure?". It names what
 * an archive leaves behind.
 *
 * Shown for every move that makes the policy bite harder (see `sharpening`).
 *
 * The description has four branches (loading, failed, too young, measured) so
 * the dialog never asserts something it cannot know, such as "your serve
 * record does not cover 90 days" after a failed request.
 */
function EnableRetirementDialog({
  isOpen,
  days,
  previousDays,
  preview,
  previewFailed,
  pending,
  onCancel,
  onConfirm,
}: {
  isOpen: boolean;
  days: UnusedRetireDays | null;
  /** The SAVED window this replaces. `null` is Never, i.e. turning it on. */
  previousDays: UnusedRetireDays | null;
  preview: UnusedRetirePreview | undefined;
  previewFailed: boolean;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const sharpening = previousDays !== null;
  // Loading is the one state that blocks: everything else is a decision the
  // person can make on what they have been told. Confirming mid-flight would let
  // them approve a number that is about to appear underneath them.
  const stillChecking = !preview && !previewFailed;

  const consequence = `Each one keeps its history, says why it was archived, and can be restored from Knowledge.`;

  const description = (() => {
    if (stillChecking) return `Checking what ${days} days would archive…`;
    if (!preview)
      return `We could not check what is eligible right now. Turning this on is still safe: the first run makes its own count, and ${consequence.charAt(0).toLowerCase()}${consequence.slice(1)}`;
    if (!preview.measured)
      return `Nothing can be archived yet: Harbor has not been recording which rules reach agents for ${days} days. The setting starts working on the first Sunday after it has.`;

    const n = preview.eligibleCount;
    const capped =
      n > preview.perRunCap
        ? ` The first run takes the ${preview.perRunCap} that have been quiet longest.`
        : "";
    return `${n} ${n === 1 ? "rule" : "rules"} would be archived today.${capped} ${consequence}`;
  })();

  return (
    <AlertDialog open={isOpen} onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {sharpening
              ? `Archive at ${days} days instead of ${previousDays}`
              : `Archive rules unused for ${days} days`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {sharpening && `A shorter window archives more, not fewer. `}
            {description}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <p className="text-xs text-muted-foreground">{SWEEP_CADENCE_NOTE}</p>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={onCancel}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={(event) => {
              // The parent closes it. Left to Radix, the close would also run
              // `onOpenChange(false)`, which is Cancel, and put the Select back
              // over the window just confirmed.
              event.preventDefault();
              onConfirm();
            }}
            disabled={pending || stillChecking}
          >
            {sharpening ? `Narrow to ${days} days` : "Turn it on"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// The names /knowledge uses (Rule, Memory), so one kind is not called two
// things.
const KIND_LABELS: Readonly<Record<LearningKind, string>> = {
  CONVENTION: "Rules",
  PATTERN: "Patterns",
  GOTCHA: "Gotchas",
  FACT: FACTS_LABEL,
};

const KIND_HINTS: Readonly<Record<LearningKind, string>> = {
  CONVENTION: CONVENTION_KIND_HINT,
  GOTCHA:
    "A gotcha is worth keeping precisely because nobody hits the trap often.",
  PATTERN: "Shapes that recur; silence here usually does mean unused.",
  FACT: `Every ${FACT_NOUN}, since ${FACTS_NOUN} carry no kind of their own.`,
};

/**
 * Gotcha is the case this control exists for: a gotcha is valuable for being
 * there the one time someone hits the trap, so "no agent received it in 90
 * days" is success for one. The window is one number for the whole workspace,
 * so this is the only way to say so.
 *
 * Shown only while the policy is on. Checkboxes rather than a multi-select,
 * because the four fixed options should all be visible.
 */
function ExemptKindsField({
  value,
  onToggle,
}: {
  value: LearningKind[];
  onToggle: (kind: LearningKind) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <span className="text-sm font-medium text-foreground">
          Never archive these kinds
        </span>
        <span className="text-xs leading-relaxed text-muted-foreground">
          The weekly run skips anything ticked here, however long it has been
          quiet.
        </span>
      </div>
      <div className="flex max-w-sm flex-col gap-2.5">
        {LEARNING_KINDS.map((kind) => (
          <label
            key={kind}
            className="flex cursor-pointer items-start gap-2.5"
            htmlFor={`exempt-${kind}`}
          >
            <Checkbox
              id={`exempt-${kind}`}
              checked={value.includes(kind)}
              onCheckedChange={() => onToggle(kind)}
              className="mt-0.5"
            />
            <span className="flex flex-col gap-0.5">
              <span className="text-sm text-foreground">
                {KIND_LABELS[kind]}
              </span>
              <span className="text-xs leading-relaxed text-muted-foreground">
                {KIND_HINTS[kind]}
              </span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

function PolicyField<T extends string>({
  label,
  description,
  options,
  value,
  onChange,
}: {
  label: string;
  description: string;
  options: ReadonlyArray<{ value: T; label: string; hint: string }>;
  value: T;
  onChange: (next: T) => void;
}) {
  const triggerId = useId();
  const descriptionId = useId();

  return (
    <div className="flex flex-col gap-3">
      {/* The label and the description are the trigger's name and its
          description. They were spans, and the trigger announced only the
          option it held. */}
      <div className="flex flex-col gap-1">
        <label
          htmlFor={triggerId}
          className="text-sm font-medium text-foreground"
        >
          {label}
        </label>
        <span
          id={descriptionId}
          className="text-xs leading-relaxed text-muted-foreground"
        >
          {description}
        </span>
      </div>
      <Select value={value} onValueChange={(v) => onChange(v as T)}>
        <SelectTrigger
          id={triggerId}
          aria-describedby={descriptionId}
          className="max-w-sm"
        >
          <SelectValue />
        </SelectTrigger>
        {/* Pinned to the trigger's width, as every other Select with item
            descriptions does. Unpinned, the list sizes to its longest hint
            on one line and spills past the card on both sides. */}
        <SelectContent className="w-[--radix-select-trigger-width]">
          {options.map((option) => (
            /*
             * Uses `description` rather than a stack in the children: the
             * children are echoed in the closed trigger, while `description`
             * renders outside `<ItemText>` (see `ui/select.tsx`), so the
             * trigger stays one line.
             */
            <SelectItem
              key={option.value}
              value={option.value}
              description={option.hint}
            >
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

// Skeleton in the shape of the two sections the page lands in.
function Loading() {
  return (
    <SettingsSkeleton
      sections={[
        { titled: true, rows: 2 },
        { titled: true, rows: 1 },
      ]}
    />
  );
}
