import { useEffect, useId, useMemo, useState } from "react";

import { formatDistanceStrict, formatDistanceToNow } from "date-fns";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  AlertTriangle,
  ChevronRight,
  MoreHorizontal,
  Pencil,
  Plus,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useLocation, useNavigate } from "react-router";

import { DiscardDraftDialog } from "@/components/shared/discard-draft-dialog";
import { LoadError } from "@/components/shared/load-error";
import { REVEAL_IN_ROW } from "@/components/shared/reveal-on-hover";
import {
  SegmentedGroup,
  type SegmentedOptionTone,
} from "@/components/shared/segmented-group";
import { StatRow } from "@/components/shared/stat-row";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useDiscardGuard } from "@/hooks/use-discard-guard";
import {
  type Guardrail,
  type GuardrailDraft,
  type GuardrailMatcher,
  type McpApprovedMatcher,
  type McpMatcher,
  type GuardrailMode,
  type GuardrailStat,
  type MatcherDraft,
  TARGET_CLASSES,
  buildMatcher,
  draftFromMatcher,
  cliEnforcesGuardrails,
  ENFORCING_CLI_VERSION,
  hasProvenFires,
  isFileMatcher,
  readsOnly,
  isMcpApprovedMatcher,
  isMcpMatcher,
  matcherDiffers,
  matcherDraftError,
  unmatchableMatcher,
  splitTokens,
  summarizeFires,
  useCreateGuardrail,
  useDeleteGuardrail,
  useGuardrailDraftsAvailable,
  useGuardrailFires,
  useGuardrailLibrary,
  useGuardrails,
  useGuardrailStats,
  useSetGuardrailMode,
  useUpdateGuardrail,
} from "@/lib/api/guardrails";
import { useMachineVersions } from "@/lib/api/machine-versions";
import { SPRING_FAST, springOrFade } from "@/lib/motion";
import { pageRhythm } from "@/lib/page-layout";
import { sectionTitleClass } from "@/lib/type-roles";
import { cn } from "@/lib/utils";

import { ContextPage } from "./_components/context-primitives";
import {
  ApprovedServers,
  findApprovedList,
} from "./_guardrails/approved-servers";
import { IntentBar } from "./_guardrails/intent-drafter";
import { GuardrailLibrary } from "./_guardrails/library";
import { useSuggestionFeed } from "./_guardrails/suggested-guardrails";

export function meta() {
  return [{ title: "Guardrails | Harbor" }];
}

/**
 * Two colours, and each means one thing. Red is a fire that would have
 * destroyed something that does not come back (`source`, `home`); every other
 * bucket is one quiet grey, told apart by the words in the legend.
 * Green or teal would read as "good" or "ours", which regenerable output is
 * not. `bar` colours only the legend's dots under What it caught.
 */
const BUCKET_STYLE: Record<
  string,
  { bar: string; label: string; hint?: string }
> = {
  source: {
    bar: "bg-destructive",
    label: "source trees",
    hint: "src/ app/ packages/ prisma/ docs/ migrations/ scripts/",
  },
  home: {
    bar: "bg-destructive",
    label: "agent home",
    hint: "~  $HOME  .harbor  .claude  .codex  .cursor",
  },
  unknown: {
    bar: "bg-neutral-400",
    label: "unresolved paths",
    hint: "a path still holding a $VAR, or a command naming no path at all",
  },
  other: {
    bar: "bg-neutral-400",
    label: "other paths",
    hint: "a real path matching none of the others",
  },
  build: {
    bar: "bg-neutral-300",
    label: "build output",
    hint: "dist/ build/ out/ node_modules/ .next/ coverage/ target/  ·  .log .tgz .map",
  },
  scratch: {
    bar: "bg-neutral-300",
    label: "scratch",
    hint: "/tmp/ scratchpad/ .cache/ /var/folders/  ·  any tmp or temp dir",
  },
  unclassified: { bar: "bg-neutral-300", label: "unclassified" },
};

/**
 * The labels above are stored lower-case because most uses are
 * mid-sentence ("3 source trees"). Where one starts a line it is raised here,
 * not with Tailwind's `capitalize`, which title-cases every word.
 */
function sentenceCase(label: string): string {
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/**
 * Two forms of the same word, on purpose. The ladder's segments are verbs
 * (what pressing this will do) while prose describes the state the rule is in:
 * "Block" on a button, "Blocking" in a sentence.
 *
 * `tone` keeps each rung the same colour wherever it is drawn, and forces a
 * new rung to pick one.
 */
const MODE_BADGE: Record<
  GuardrailMode,
  // Required even where it is `undefined`, so a new rung has to decide.
  { text: string; short: string; tone: SegmentedOptionTone | undefined }
> = {
  // No tone: the group's raised capsule, since watching is not an action.
  OBSERVE: { text: "Observing", short: "Observe", tone: undefined },
  // Amber: Hold stops the call for a person, so the column reads as a
  // traffic light.
  HOLD: { text: "Holding", short: "Hold", tone: "hold" },
  BLOCK: { text: "Blocking", short: "Block", tone: "destructive" },
};

/** The ladder's rungs, in the order a rule climbs them. */
const MODES: readonly GuardrailMode[] = ["OBSERVE", "HOLD", "BLOCK"];

/** What each rung does to a call, on hover over the ladder. */
const MODE_MEANS: Record<GuardrailMode, string> = {
  OBSERVE: "Counts each match and refuses nothing.",
  HOLD: "A person confirms each call. Claude Code asks at the keyboard; Codex, Cursor and Copilot refuse with a code a person lifts with harbor allow-once.",
  BLOCK:
    "Refuses each match. A person can let one call through with harbor allow-once, on the record.",
};

/**
 * The matcher, in one line, for somebody deciding whether to promote it.
 *
 * Both families, because the wire carries both. Before this it read
 * `matcher.program` unconditionally, so every file rule - the ones added later -
 * rendered the word `undefined` where the predicate should be. A page that
 * cannot describe a rule is a page you cannot safely promote from.
 */
/**
 * A command matcher rendered as the command it catches.
 *
 * **One renderer, because the row and the authoring dialog must not disagree
 * about what a rule means.** The dialog shows this while somebody types and the
 * table shows it afterwards; two spellings of the same matcher is a person
 * checking their work against a different sentence than the one that will run.
 */
function commandText(parts: {
  program: string;
  argv?: readonly string[];
  flags?: readonly string[];
}): string {
  return [parts.program, ...(parts.argv ?? []), ...(parts.flags ?? [])]
    .filter((token) => token !== "")
    .join(" ");
}

/**
 * The same line as `MatcherLine`, as a plain string.
 *
 * Because the cell truncates now. The matcher moved into a column of its
 * own when the row became one line, and a column has a width - so a long
 * predicate is clipped, and a clipped predicate with no way to read the rest is
 * a rule the page cannot describe. The `title` is that way; the panel below the
 * row is the other.
 */
/**
 * An MCP matcher as one line: the tool, and what narrows it.
 *
 * Prefixed `MCP` so the row says which route the rule guards: a tool named
 * `delete_file` and a file rule are different things on the same page.
 */
function mcpText(matcher: McpMatcher): string {
  return (
    `MCP ${matcher.mcpTool}` +
    (matcher.mcpServer ? ` · on ${matcher.mcpServer}` : "") +
    (matcher.writesSql ? " · only SQL that writes" : "")
  );
}

/** The approved-servers list (rule B) as one line. */
function approvedText(matcher: McpApprovedMatcher): string {
  const count = matcher.mcpApproved.length;
  return `MCP servers · ${count} approved`;
}

function matcherTitle(matcher: GuardrailMatcher): string {
  if (isMcpMatcher(matcher)) return mcpText(matcher);
  if (isMcpApprovedMatcher(matcher)) return approvedText(matcher);
  const bucketSuffix = matcher.targetClass?.length
    ? ` · only on ${matcher.targetClass.join(", ")}`
    : "";

  if (isFileMatcher(matcher)) {
    return (
      `${matcher.tool ?? "Write/Edit"} ${matcher.pathGlob.join(" ")}` +
      (matcher.notPathGlob?.length
        ? ` · except ${matcher.notPathGlob.join(" ")}`
        : "") +
      bucketSuffix
    );
  }

  const flags = [...(matcher.flags ?? []), ...(matcher.anyFlags ?? [])];
  return (
    commandText({ program: matcher.program, argv: matcher.argv, flags }) +
    (matcher.afterToken ? ` · after ${matcher.afterToken}` : "") +
    bucketSuffix
  );
}

function MatcherLine({ matcher }: { matcher: GuardrailMatcher }) {
  if (isMcpMatcher(matcher) || isMcpApprovedMatcher(matcher)) {
    return (
      <p
        className="truncate font-mono text-xs text-text-tertiary"
        title={matcherTitle(matcher)}
      >
        {matcherTitle(matcher)}
      </p>
    );
  }
  const bucketSuffix = matcher.targetClass?.length
    ? ` · only on ${matcher.targetClass.join(", ")}`
    : "";

  if (isFileMatcher(matcher)) {
    return (
      <p
        className="truncate font-mono text-xs text-text-tertiary"
        title={matcherTitle(matcher)}
      >
        {matcher.tool ?? "Write/Edit"} {matcher.pathGlob.join(" ")}
        {matcher.notPathGlob?.length
          ? ` · except ${matcher.notPathGlob.join(" ")}`
          : ""}
        {bucketSuffix}
      </p>
    );
  }

  const flags = [...(matcher.flags ?? []), ...(matcher.anyFlags ?? [])];
  return (
    <p
      className="truncate font-mono text-xs text-text-tertiary"
      title={matcherTitle(matcher)}
    >
      {commandText({ program: matcher.program, argv: matcher.argv, flags })}
      {matcher.afterToken ? ` · after ${matcher.afterToken}` : ""}
      {bucketSuffix}
    </p>
  );
}

/** The one number this page exists to make readable, said in words. */
function SeenSummary({
  stat,
  reads,
}: {
  stat: GuardrailStat | undefined;
  reads: boolean;
}) {
  if (!stat || stat.fires === 0) {
    return <span className="text-2xs text-text-tertiary">nothing seen</span>;
  }

  const unrecoverable = unrecoverableCount(stat, reads);

  return (
    <span className="text-2xs text-text-tertiary">
      {reads ? (
        "reads, so nothing destroyed"
      ) : unrecoverable > 0 ? (
        <span className="text-destructive">{unrecoverable} unrecoverable</span>
      ) : classifiedCount(stat) === 0 ? (
        /* Says the fact about the rule: this kind of rule has nothing to
           grade. `CaughtDigest` below says the rest. */
        "no paths to grade"
      ) : (
        "none unrecoverable"
      )}
    </span>
  );
}

/**
 * What the row says about a rule. Any rule may be armed; these notes only
 * say what is true of it, so nobody believes a rule that matches nothing
 * covers them.
 */
interface LadderNote {
  /** The full sentence, shown in the panel below the row. */
  readonly text: string;
  /**
   * Only breadth is a caution. "Never matched anything" is a fact about a
   * rule, so it is not coloured as a warning.
   */
  readonly caution: boolean;
}

function ladderNotes(
  guardrail: Guardrail,
  stat: GuardrailStat | undefined,
): LadderNote[] {
  const notes: LadderNote[] = [];

  if (!hasProvenFires(guardrail.evidence, stat, guardrail.matcherChangedAt)) {
    /**
     * The edit is only the reason when the edit excluded something. Any fire
     * under this key is older than the watermark, because a newer one would
     * have satisfied `hasProvenFires` above, so the count alone answers it.
     */
    notes.push(
      guardrail.matcherChangedAt !== null && (stat?.fires ?? 0) > 0
        ? {
            text: "Nothing has matched it since what it catches was changed, so the older fires describe the old pattern rather than this one.",
            caution: false,
          }
        : {
            text: "It has never matched anything. Worth knowing, and not a reason it cannot enforce: a rule for something that has not happened yet is most of why anybody writes one.",
            caution: false,
          },
    );
  }

  /**
   * Ahead of everything else, because it makes the rest meaningless. A
   * rule whose subcommand is a flag cannot fire, so its "never matched
   * anything" above is true and misleading at once.
   */
  const unmatchable = unmatchableMatcher(guardrail.matcher);
  if (unmatchable !== null) notes.push({ text: unmatchable, caution: true });

  if (guardrail.mode !== "OBSERVE" && !guardrail.remedy) {
    notes.push({
      text: "It has no remedy, so a refusal will name nothing to run instead. Allowed, and it makes the refusal less useful to whoever hits it.",
      caution: false,
    });
  }

  return notes;
}

/**
 * The same notes, at length, in the panel one click below the row.
 *
 * Stated as facts about the rule, not as conditions on it.
 */
function LadderNotes({
  guardrail,
  stat,
}: {
  guardrail: Guardrail;
  stat: GuardrailStat | undefined;
}) {
  const notes = ladderNotes(guardrail, stat);
  if (notes.length === 0) return null;

  return (
    <div className="space-y-1.5">
      {notes.map((note) => (
        <p
          key={note.text}
          className={cn(
            "flex items-start gap-1.5 text-xs leading-relaxed",
            note.caution ? "text-destructive" : "text-text-secondary",
          )}
        >
          {note.caution ? (
            <AlertTriangle
              className="mt-0.5 size-3 shrink-0"
              aria-hidden="true"
            />
          ) : null}
          {note.text}
        </p>
      ))}
    </div>
  );
}

/**
 * The ladder as the shared `SegmentedGroup`, in the row it governs.
 *
 * Colour is consequence: Block's chosen pill is `destructive` and Hold's is
 * amber, so the Mode column reads as a traffic light. Observe is the group's
 * raised capsule (`tone="raised"`), because watching is not an action. A title
 * on every rung says what it does to a call.
 *
 * It sits next to what it changes, not in the actions menu. No rung is
 * locked. It renders the control only; captions live in `LadderRowNotes`.
 */
function ModeLadder({ guardrail }: { guardrail: Guardrail }) {
  const setMode = useSetGuardrailMode();

  return (
    <SegmentedGroup
      label={`Mode for ${guardrail.title}`}
      options={MODES.map((mode) => ({
        key: mode,
        label: MODE_BADGE[mode].short,
        tone: MODE_BADGE[mode].tone,
        title: MODE_MEANS[mode],
      }))}
      active={guardrail.mode}
      tone="raised"
      className="shrink-0"
      /**
       * Deliberately not `disabled={setMode.isPending}`. The mutation is
       * optimistic, so `guardrail.mode` is already the mode being pressed;
       * greying the control out would make the chosen rung look broken. A
       * second press before the first answers simply re-targets.
       */
      onSelect={(key) =>
        setMode.mutate({
          guardrailId: guardrail.id,
          mode: key as GuardrailMode,
        })
      }
    />
  );
}

/**
 * A BLOCK rule somebody switched off on their own
 * machine says so beside its rung. The override is legal and stays legal; what
 * this ends is the lead believing a rule blocks everywhere when it does not.
 *
 * People, not machines, and never names: a fire names its person and no
 * laptop, and the count is all the page may know.
 */
function SwitchedOffLocally({
  guardrail,
  stat,
}: {
  guardrail: Guardrail;
  stat: GuardrailStat | undefined;
}) {
  const people = switchedOffPeople(guardrail, stat);
  if (people === 0) return null;
  return (
    <span
      className="min-w-0 truncate text-2xs text-text-tertiary"
      title="Switched off on this machine: your rule file sets this rule to Observe, so it does not block here."
    >
      switched off here
    </span>
  );
}

/**
 * A file rule whose pattern is over the wildcard cap is sent to no machine,
 * so its rung would otherwise claim enforcement that happens nowhere. Editing
 * the pattern clears it, and the save says what counts.
 */
function NotSentToMachines({ guardrail }: { guardrail: Guardrail }) {
  if (guardrail.servedToMachines !== false) return null;
  return (
    <span
      className="min-w-0 truncate text-2xs text-status-warning"
      title="Machines do not receive this rule: a file pattern uses more than 4 wildcards (* or ?), which can stall the hook on older CLIs. Edit the pattern to send it again."
    >
      not sent to machines
    </span>
  );
}

/** How many people switched an enforcing rule off locally; 0 for a watched one. */
function switchedOffPeople(
  guardrail: Guardrail,
  stat: GuardrailStat | undefined,
): number {
  if (guardrail.mode === "OBSERVE") return 0;
  return stat?.switchedOffLocally ?? 0;
}

/** The "allowed once" and "disputed" counts, as the phrases the row prints. */
function peopleSaidParts(stat: GuardrailStat | undefined): string[] {
  const exceptions = stat?.exceptions ?? 0;
  const disputes = stat?.disputes ?? 0;
  return [
    exceptions > 0 ? `${exceptions} allowed once` : null,
    disputes > 0 ? `${disputes} disputed` : null,
  ].filter((part): part is string => part !== null);
}

/**
 * Whether a row prints anything beside its ladder.
 *
 * Read from the same two helpers the notes render from, so the table's
 * wider Mode column and the notes it makes room for cannot disagree.
 */
function hasLadderNotes(
  guardrail: Guardrail,
  stat: GuardrailStat | undefined,
): boolean {
  return (
    guardrail.servedToMachines === false ||
    switchedOffPeople(guardrail, stat) > 0 ||
    peopleSaidParts(stat).length > 0
  );
}

/**
 * Round 6: what people did about a rule, as two
 * counts on its one line. The reasons are in the panel below the row
 * (`PeopleSaid`); the counts are what makes somebody open it.
 *
 * **Several exceptions or any dispute is the signal the rule is drawn too
 * wide**, which is the one thing a fire count cannot say.
 */
function PeopleSaidCounts({ stat }: { stat: GuardrailStat | undefined }) {
  const parts = peopleSaidParts(stat);
  if (parts.length === 0) return null;
  const line = parts.join(" · ");
  return (
    <span className="min-w-0 truncate text-2xs text-text-tertiary" title={line}>
      {line}
    </span>
  );
}

/**
 * The reasons behind those counts, and the newest shared dry run, in the panel.
 *
 * The sentence a person typed, quoted. An exception or a dispute with no
 * reason is a number nobody can act on; the reason is what lets the author
 * decide between narrowing the rule, moving it to Hold, or keeping it.
 */
function PeopleSaid({
  guardrail,
  stat,
}: {
  guardrail: Guardrail;
  stat: GuardrailStat | undefined;
}) {
  const lines: string[] = [];
  if (stat?.lastException && (stat.exceptions ?? 0) > 0) {
    const n = stat.exceptions ?? 0;
    lines.push(
      `A person let ${n === 1 ? "1 call" : `${n} calls`} through with harbor allow-once. Latest reason: “${stat.lastException.reason}”`,
    );
  }
  if (stat?.lastDispute && (stat.disputes ?? 0) > 0) {
    const n = stat.disputes ?? 0;
    lines.push(
      `Disputed ${n === 1 ? "1 time" : `${n} times`}. Latest: “${stat.lastDispute.reason}”`,
    );
  }
  if (stat?.dryRun) {
    lines.push(
      `A dry run over one laptop's agent history matched ${stat.dryRun.matched} of ${stat.dryRun.total} calls in ${stat.dryRun.days} days.`,
    );
  }
  const key =
    typeof guardrail.matcher.id === "string" ? guardrail.matcher.id : null;
  return (
    <div className="space-y-1.5">
      {lines.map((line) => (
        <p key={line} className="text-xs leading-relaxed text-text-secondary">
          {line}
        </p>
      ))}
      {key && guardrail.mode === "OBSERVE" ? (
        <p className="text-2xs text-text-tertiary">
          Before you block it, see how often it would have fired:{" "}
          <code className="font-mono">harbor guardrail test {key}</code>
        </p>
      ) : null}
    </div>
  );
}

/**
 * How many of a rule's fires destroyed something that does not come back.
 *
 * Extracted so the row's COUNT and the panel's sentence cannot disagree -
 * the count turns red off the same arithmetic that `SeenSummary` words.
 */
function unrecoverableCount(
  stat: GuardrailStat | undefined,
  reads: boolean,
): number {
  // A read destroys nothing, wherever the file sits (`readsOnly`).
  if (!stat || reads) return 0;
  return (stat.byTargetClass.source ?? 0) + (stat.byTargetClass.home ?? 0);
}

/**
 * How many of a rule's fires were graded by what they would destroy.
 *
 * Zero here is "this rule has no paths", never "these paths were safe".
 * `_guardrail.mjs` writes `targetClass` only for a matcher that declared its
 * operands are targets, so every non-path rule - `npm publish`, `git commit
 * --no-verify`, any `grep` rule - sits at zero forever by construction. Reading
 * that as a clean bill of health is the page lying reassuringly, which is the
 * one failure mode this whole feature is built against.
 */
function classifiedCount(stat: GuardrailStat): number {
  return stat.fires - (stat.byTargetClass.unclassified ?? 0);
}

/**
 * A ceiling on the SAMPLE, not on the count. The digest's total comes
 * from `GuardrailStat`, which counts the whole ledger; this bounds only how many
 * rows are read to describe the composition, and the section subtitle says so
 * out loud when it bit. 200 keeps a runaway
 * candidate with tens of thousands of fires from shipping them all into a panel.
 */
const DIGEST_SAMPLE = 200;

/**
 * The whole "What it caught" block: the rule's vital signs, then what it
 * caught in whichever vocabulary applies to it.
 *
 * The strip is family-independent and the section under it is not.
 * Refusals and reach are true of every rule; what it caught splits. A path
 * rule gets the destructiveness legend, and a rule whose matcher declared no
 * paths gets the ledger, because it scores zero in every bucket by
 * construction.
 */
function CaughtSection({
  stat,
  ordered,
  reads,
}: {
  stat: GuardrailStat;
  ordered: ReadonlyArray<{ bucket: string; count: number }>;
  reads: boolean;
}) {
  const { data, isPending } = useGuardrailFires(stat.candidateKey, {
    limit: DIGEST_SAMPLE,
  });
  const digest = data ? summarizeFires(data, stat.fires) : null;
  const graded = classifiedCount(stat) > 0;

  /**
   * The window is said once, in the subtitle, rather than as a qualifier
   * under each tile.
   */
  const subtitle: string[] = [];
  if (digest?.lastFiredAt) {
    subtitle.push(
      `last fired ${formatDistanceToNow(new Date(digest.lastFiredAt), {
        addSuffix: true,
      })}`,
    );
  }
  if (
    digest?.firstFiredAt &&
    digest.lastFiredAt &&
    digest.firstFiredAt !== digest.lastFiredAt
  ) {
    subtitle.push(
      `over ${formatDistanceStrict(
        new Date(digest.firstFiredAt),
        new Date(digest.lastFiredAt),
      )}`,
    );
  }
  // The sample is capped and the aggregate is not, so a strip worded off 200
  // rows while the ledger holds 3,412 is a census claim made from page one.
  if (digest?.truncated) {
    subtitle.push(
      `read from the most recent ${digest.sampled} of ${digest.total.toLocaleString()}`,
    );
  }

  return (
    <div className="space-y-2">
      <p className="flex items-baseline gap-2 text-2xs font-medium text-text-tertiary">
        What it caught
        <SeenSummary stat={stat} reads={reads} />
        {subtitle.length > 0 ? (
          <span className="font-normal">{subtitle.join(", ")}</span>
        ) : null}
      </p>

      {isPending || digest === null ? (
        <Skeleton className="h-[86px] w-full rounded-lg" />
      ) : (
        /* The shared `StatRow`, one radius tier down: `rounded-2xl` is for a
           card that owns a region of the screen, and this one lives inside the
           table's card, which carries no shadow. */
        /* No `info` on any tile: `MetricInfo` renders a Radix tooltip, and
           `/guardrails` mounts no `TooltipProvider`, so an info dot would
           throw. `StatRow` requires `detail` so the qualifier has a home. */
        <StatRow
          /* No fill: inside a card that is already `bg-card`, a second
             surface would read as the page. Divided and bordered says "one
             instrument, three readings". */
          className="rounded-lg bg-transparent shadow-none"
          stats={[
            {
              label: "Refused",
              /* The pair, never a bare count: `1` alone does not say whether
                 that is one in nine or one in nine hundred. */
              value: `${digest.refused} of ${digest.sampled}`,
              /* "at the time" is load-bearing: the mode is the one at the
                 MOMENT each fire happened, so a rule promoted yesterday still
                 reports the fires it merely watched as watched. */
              detail:
                digest.refused === 0
                  ? "in Observe at the time, stopped nobody"
                  : "stopped before the command ran",
            },
            {
              label: "Sessions",
              value: digest.sessions.toLocaleString(),
              /* Thirty fires in one session is a runaway loop; thirty across
                 thirty is a rule in everybody's way. The fire count alone reads
                 identically for both. */
              detail:
                digest.unattributed > 0
                  ? `${digest.unattributed} fires named no session`
                  : "distinct agent sessions",
            },
          ]}
        />
      )}

      {graded ? (
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-text-secondary">
          {ordered.map(({ bucket, count }) => (
            <span key={bucket} className="inline-flex items-center gap-1.5">
              <span
                className={cn(
                  "size-2 rounded-full",
                  reads
                    ? "bg-neutral-400"
                    : (BUCKET_STYLE[bucket]?.bar ?? "bg-muted"),
                )}
              />
              {count} {BUCKET_STYLE[bucket]?.label ?? bucket}
            </span>
          ))}
        </div>
      ) : (
        <p className="text-xs text-text-secondary">
          This rule names no paths, so nothing here is graded by what it would
          destroy.
        </p>
      )}
    </div>
  );
}

/**
 * The Seen column, on its `<th>` and every `<td>` (the `<col>` carries the
 * `table-column` twin). Below `lg` it gives up the count, which the row's
 * panel breaks down anyway, and never the command, the ladder or the `⋯`.
 */
const SEEN_CELL = "hidden lg:table-cell";

function GuardrailRow({
  guardrail,
  command,
  stat,
}: {
  guardrail: Guardrail;
  /** How the library names it, for one added from there. */
  command: string | undefined;
  stat: GuardrailStat | undefined;
}) {
  const reduced = useReducedMotion();
  const [open, setOpen] = useState(false);
  // Mounted only while open, so each dialog initialises its state from the
  // rule as it is NOW. A persistently mounted form would show whatever was
  // typed into it before the last save.
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const badge = MODE_BADGE[guardrail.mode];
  /**
   * The ladder's caption and the Seen count read one number. `stat` is
   * keyed by `matcher.id`, which is what machines fire under, so the panel
   * cannot say "never matched anything" beside a row counting twelve.
   */
  const fires = stat?.fires ?? 0;

  const ordered =
    stat && stat.fires > 0
      ? [...TARGET_CLASSES, "unclassified" as const]
          .map((bucket) => ({ bucket, count: stat.byTargetClass[bucket] ?? 0 }))
          .filter((slice) => slice.count > 0)
      : [];

  return (
    <>
      {/* One row is one line. What a cell cannot hold on one line is either
          its own column (the matcher, the notes) or one click down in the
          panel, so everything aligns to a single baseline. */}
      <tr
        className={cn(
          "group h-11 border-b border-border",
          "transition-colors duration-fast ease-apple",
          /* The open row carries no resting fill: a faint tint reads as a
             missing background beside the white stat strip, and a stronger one
             makes a grey slab. The table stays one continuous surface; the
             chevron and the panel carry the "open" state. */
          "hover:bg-neutral-50 active:bg-neutral-150",
        )}
      >
        {/* The chevron is not a second control. `tabIndex={-1}` and
            `aria-hidden` keep it clickable for a mouse while the row exposes
            one control, the title, which carries the `aria-expanded`. */}
        <td className="w-9 pl-3">
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            onClick={() => setOpen((prev) => !prev)}
            className="flex size-6 items-center justify-center rounded text-text-tertiary transition-colors duration-fast ease-apple hover:text-text-primary"
          >
            <ChevronRight
              className={cn(
                "size-3.5 transition-transform duration-base ease-collapse",
                open && "rotate-90",
              )}
            />
          </button>
        </td>

        {/* The command is what a reader scans for ("is `git push --force`
            on?"), and it reads the same as its library row. A hand-written
            rule shows its matcher instead. */}
        <td className="min-w-0 pr-4">
          {command ? (
            <p
              className="truncate font-mono text-xs font-medium text-text-primary"
              title={matcherTitle(guardrail.matcher)}
            >
              {command}
            </p>
          ) : (
            <MatcherLine matcher={guardrail.matcher} />
          )}
        </td>

        {/* What the agent is told, and where, when it is one Space's. The list
            only carries a Space's guardrail to people who can read that Space. */}
        <td className="min-w-0 pr-6">
          <button
            type="button"
            onClick={() => setOpen((prev) => !prev)}
            aria-expanded={open}
            aria-label={`${open ? "Hide" : "Show"} details for ${guardrail.title}`}
            className="flex w-full min-w-0 items-center gap-2 rounded text-left text-sm text-text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
          >
            {guardrail.space ? (
              <span
                className="shrink-0 rounded-full border border-border px-2 py-px text-2xs text-text-tertiary"
                title={`Refuses only in repos linked to ${guardrail.space.name}`}
              >
                {guardrail.space.name}
              </span>
            ) : null}
            <span className="min-w-0 truncate">{guardrail.title}</span>
          </button>
        </td>

        {/* A number column, laid out like one: right-aligned and
            `tabular-nums` so reading down compares magnitudes. Red when any
            fire would have destroyed something that does not come back; a
            zero recedes. The split by bucket lives in the panel below.
            "Seen", never "happened": fires queue on disk and drain on the
            next prompt, so the count is a floor. */}
        <td
          className={cn(
            "pr-6 text-right text-sm tabular-nums",
            SEEN_CELL,
            fires === 0
              ? "text-text-tertiary"
              : unrecoverableCount(stat, readsOnly(guardrail.matcher)) > 0
                ? "text-destructive"
                : "text-text-primary",
          )}
        >
          {fires.toLocaleString()}
        </td>

        {/* Nothing in this cell may paint past it, or it would cover the `⋯`
            button. The column is sized for the ladder and the notes truncate
            rather than spill. */}
        <td className="pr-2">
          <div className="flex min-w-0 items-center gap-2">
            <ModeLadder guardrail={guardrail} />
            <NotSentToMachines guardrail={guardrail} />
            <SwitchedOffLocally guardrail={guardrail} stat={stat} />
            <PeopleSaidCounts stat={stat} />
          </div>
        </td>

        {/* Recedes at rest, and never from the keyboard: the rare acts (edit,
            delete) stay out of the scan, but a faded icon button is still a
            tab stop, so it returns on focus and while its menu is open. */}
        <td className="pr-3">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className={cn(
                  "transition-opacity duration-fast ease-apple",
                  REVEAL_IN_ROW,
                  "focus-visible:opacity-100",
                  "data-[state=open]:opacity-100 motion-reduce:opacity-100",
                )}
                aria-label={`Actions for ${guardrail.title}`}
              >
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setEditing(true)}>
                <Pencil className="mr-2 size-4" />
                Edit
              </DropdownMenuItem>
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onSelect={() => setDeleting(true)}
              >
                <Trash2 className="mr-2 size-4" />
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </td>
      </tr>

      {/* The panel unfolds from its row. The `<tr>` mounts at full speed and
          the box inside it wipes open, because a `<tr>` ignores
          `overflow: hidden` and a `<div>` in a cell does not. Enter and exit
          are one explicit path, so re-clicking mid-open reverses the wipe
          from where it is. */}
      <AnimatePresence initial={false}>
        {open ? (
          <motion.tr
            key="detail"
            /* No fill, for the reason on the row above: the panel is part of
               the same surface, not a tray sliding out from under it. */
            className="border-b border-border"
          >
            <td />
            <td colSpan={5} className="p-0">
              <motion.div
                initial={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }}
                transition={springOrFade(SPRING_FAST, reduced)}
                className="overflow-hidden"
              >
                <div className="space-y-3 py-3 pr-4">
                  {/* The whole message; the cell above truncates it to one
                      line. */}
                  <div className="space-y-1">
                    <p className="text-2xs font-medium text-text-tertiary">
                      Tells the agent
                    </p>
                    <p className="max-w-[80ch] text-sm text-text-primary">
                      {guardrail.title}
                    </p>
                  </div>
                  {guardrail.remedy ? (
                    <div className="space-y-1">
                      {/* Sentence case, not an uppercase eyebrow: those are
                          for popovers and column heads, and two stacked down
                          one panel would shout. */}
                      <p className="text-2xs font-medium text-text-tertiary">
                        Offers instead
                      </p>
                      <code className="block break-all font-mono text-xs text-text-primary">
                        {guardrail.remedy.run}
                      </code>
                      {guardrail.remedy.does ? (
                        <p className="text-xs text-text-secondary">
                          {guardrail.remedy.does}
                        </p>
                      ) : null}
                    </div>
                  ) : null}

                  {/* `stat &&` is redundant against `ordered`, which is empty
                      without one, but it narrows the type for the compiler. */}
                  {stat && ordered.length > 0 ? (
                    <CaughtSection
                      stat={stat}
                      ordered={ordered}
                      reads={readsOnly(guardrail.matcher)}
                    />
                  ) : (
                    <p className="text-xs text-text-secondary">
                      Nothing seen yet. A rule that has never fired is a prompt
                      to look, not evidence that it is unnecessary.
                    </p>
                  )}

                  <LadderNotes guardrail={guardrail} stat={stat} />

                  <PeopleSaid guardrail={guardrail} stat={stat} />

                  {guardrail.evidence ? (
                    // A floor, and it says so: one replay over the transcripts
                    // still on one machine, and transcripts rotate.
                    // "Promoted on" is only for a rule that was promoted.
                    <p className="text-2xs text-text-tertiary">
                      {guardrail.mode === "OBSERVE"
                        ? "A replay saw "
                        : "Promoted on "}
                      {guardrail.evidence.fires} matches across{" "}
                      {guardrail.evidence.sessions} sessions in{" "}
                      {guardrail.evidence.window}, which is a floor rather than
                      a census. Currently {badge.text.toLowerCase()}.
                    </p>
                  ) : null}
                </div>
              </motion.div>
            </td>
          </motion.tr>
        ) : null}
      </AnimatePresence>

      {editing ? (
        <GuardrailDialog guardrail={guardrail} open onOpenChange={setEditing} />
      ) : null}
      {deleting ? (
        <DeleteGuardrailDialog
          guardrail={guardrail}
          open
          onOpenChange={setDeleting}
        />
      ) : null}
    </>
  );
}

/**
 * What a person may author, and what they may not: one dialog for both
 * creating and editing, because two forms over one shape is how the two drift.
 *
 * There is no mode control and no evidence field: a rule is born in observe,
 * and a text input for "evidence" would be a text input for inventing it.
 *
 * Editing an enforcing rule that has evidence resets its ladder when the
 * matcher changes, because that evidence describes the old predicate.
 */
/**
 * What the boxes catch, said back in one line under them. It only echoes what
 * was typed; the page does not know what machines have run.
 */
/**
 * The command fields read back as one line, with the two things a person
 * would not guess: every flag listed must be there, and an npm script that
 * runs the command is still caught (it matches the resolved command).
 */
function MatcherPreview({ draft }: { draft: MatcherDraft }) {
  const line = commandText({
    program: draft.program.trim(),
    argv: splitTokens(draft.argv),
    flags: splitTokens(draft.flags),
  });
  if (draft.program.trim() === "") {
    return (
      <p className="text-xs text-text-secondary">
        Every flag you list must be there, and it is caught inside an npm script
        too.
      </p>
    );
  }

  return (
    <p className="text-xs text-text-secondary">
      Catches <span className="font-mono text-text-primary">{line}</span>, with
      every flag listed, even inside an npm script.
    </p>
  );
}

/**
 * What "Enforce this" did, said above the boxes it filled.
 *
 * A draft is a claim to check, not a decision: the model read one sentence,
 * and the person knows which commands the rule means. The remedy box is left
 * empty on purpose, because an agent will execute that command.
 */
function DraftedFromRule({ prefill }: { prefill: GuardrailDraft }) {
  /** The model's line as a sentence of its own, or nothing. */
  const sentence = (text: string | null): string => {
    const trimmed = text?.trim() ?? "";
    if (trimmed === "") return "";
    return /[.!?]$/.test(trimmed) ? `${trimmed} ` : `${trimmed}. `;
  };

  return (
    <p className="mt-3 rounded-lg bg-neutral-50 px-3 py-2 text-xs text-text-secondary">
      {prefill.matcher
        ? `Drafted from the rule. ${sentence(prefill.reason)}Check it catches what the rule means before you save.`
        : "Harbor could not draft what this rule catches. Fill in the command below; it will be saved with the rule."}
    </p>
  );
}

/**
 * Where a guardrail drafted from a rule will refuse, said before it is saved.
 *
 * A guardrail carries one Space, and a rule can be filed in several. A
 * rule in more than one offers its own Spaces and nothing else, the first by
 * default. A workspace-wide rule's guardrail applies in every repo, which is
 * also what a hand-written guardrail does: that form gets no picker.
 */
function AppliesIn({
  spaces,
  spaceId,
  onChange,
}: {
  spaces: { id: string; name: string }[];
  spaceId: string | null;
  onChange: (id: string) => void;
}) {
  const selectId = useId();
  const [only] = spaces;

  if (only === undefined) {
    return (
      <p className="text-xs text-text-secondary">Applies in every repo.</p>
    );
  }
  if (spaces.length === 1) {
    return (
      <p className="text-xs text-text-secondary">
        Applies in {only.name}, in the repos linked to that Space.
      </p>
    );
  }
  return (
    <div className="space-y-1.5">
      <Label htmlFor={selectId}>Applies in</Label>
      <Select value={spaceId ?? only.id} onValueChange={onChange}>
        <SelectTrigger id={selectId}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {spaces.map((space) => (
            <SelectItem key={space.id} value={space.id}>
              {space.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-text-secondary">
        A guardrail applies in one Space. This rule is filed in {spaces.length},
        so pick the one whose repos should refuse it.
      </p>
    </div>
  );
}

function GuardrailDialog({
  guardrail,
  prefill,
  open,
  onOpenChange,
}: {
  /** Absent when creating. */
  guardrail?: Guardrail;
  /**
   * "Enforce this": a NEW rule, opened with what was drafted from a rule on
   * /knowledge, and saved bound to that rule. Never combined with `guardrail`.
   */
  prefill?: GuardrailDraft;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const editing = guardrail !== undefined;
  const reducedMotion = useReducedMotion();
  const existing = guardrail?.matcher;
  // Drafted fields seed the form exactly as a stored matcher would, so the
  // person reads and edits the same boxes either way. The empty `id` never
  // leaves: `buildMatcher` names a new rule on save.
  const seeded: GuardrailMatcher | undefined =
    existing ?? (prefill?.matcher ? { id: "", ...prefill.matcher } : undefined);
  /**
   * The matcher boxes stay editable on an armed rule. The dialog says, right
   * above them, that the edit reaches every machine on the next sync.
   */
  const editingLiveRule = editing && guardrail.mode !== "OBSERVE";

  const [title, setTitle] = useState(guardrail?.title ?? prefill?.title ?? "");
  // "Enforce this" only: the rule's Spaces, and the one this guardrail goes in.
  const ruleSpaces = prefill?.spaces ?? [];
  const [spaceId, setSpaceId] = useState<string | null>(
    ruleSpaces[0]?.id ?? null,
  );
  const [draft, setDraft] = useState<MatcherDraft>(() =>
    draftFromMatcher(seeded),
  );
  const [moreOpen, setMoreOpen] = useState(
    // Open when the rule already uses one of these, so an edit never hides a
    // predicate that is currently deciding what gets refused.
    () =>
      draft.anyFlags !== "" ||
      draft.notFlags !== "" ||
      draft.afterToken !== "" ||
      draft.minPositional !== "" ||
      draft.buckets.length > 0,
  );
  const [remedyRun, setRemedyRun] = useState(guardrail?.remedy?.run ?? "");
  const [remedyDoes, setRemedyDoes] = useState(guardrail?.remedy?.does ?? "");

  // Every way into this dialog mounts it fresh, so the first render's values
  // ARE what it opened with: empty, a stored rule, or an "Enforce this" draft.
  const form = JSON.stringify({ title, draft, remedyRun, remedyDoes });
  const [openedWith] = useState(form);
  // A save closes through `onOpenChange` and never asks.
  const guard = useDiscardGuard({ dirty: form !== openedWith, onOpenChange });

  /**
   * So the form does not open with an error: `matcherDraftError` answers for
   * an empty draft too. Set from `set`, which every matcher control funnels
   * through, so clearing the program box after typing counts as touched.
   */
  const [matcherTouched, setMatcherTouched] = useState(false);
  const set = (patch: Partial<MatcherDraft>) => {
    setMatcherTouched(true);
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const create = useCreateGuardrail();
  const update = useUpdateGuardrail();
  const pending = create.isPending || update.isPending;

  const matcherError = matcherDraftError(draft);
  /** The half a remedy cannot do without, said rather than discarded. */
  const remedyError =
    remedyDoes.trim() !== "" && remedyRun.trim() === ""
      ? "A remedy needs the command to run. The sentence on its own has nothing to offer."
      : null;
  const formError = matcherError ?? remedyError;
  const canSubmit = title.trim() !== "" && formError === null;
  /**
   * What is shown is not what blocks the save. The matcher's complaint waits
   * for the boxes to be touched; the remedy's cannot appear before somebody
   * typed, so it shows at once. Using the shown matcher error, not
   * `formError`, keeps an untouched program from masking a remedy error.
   */
  const shownError = (matcherTouched ? matcherError : null) ?? remedyError;

  const submit = () => {
    /**
     * The command alone is a remedy; the sentence is optional (`reasonFor`
     * omits the explanation when there is none). `remedyError` covers the
     * other half, a sentence with no command.
     */
    const remedy = remedyRun.trim()
      ? {
          run: remedyRun.trim(),
          ...(remedyDoes.trim() ? { does: remedyDoes.trim() } : {}),
        }
      : null;
    const matcher = buildMatcher(draft, existing?.id);

    if (!editing) {
      create.mutate(
        {
          title: title.trim(),
          matcher,
          ...(remedy ? { remedy } : {}),
          ...(prefill ? { conventionId: prefill.conventionId } : {}),
          ...(prefill && spaceId !== null
            ? { scopeLevel: "PROJECT" as const, spaceId: spaceId }
            : {}),
        },
        { onSuccess: () => onOpenChange(false) },
      );
      return;
    }

    update.mutate(
      {
        guardrailId: guardrail.id,
        input: {
          title: title.trim(),
          // Omitted entirely when frozen. Sending it unchanged would be
          // harmless; sending it while the server refuses matcher edits on an
          // armed rule turns a title fix into a 422.
          matcher,
          remedy,
        },
      },
      { onSuccess: () => onOpenChange(false) },
    );
  };

  const willResetLadder =
    editing && guardrail.evidence !== null && matcherDiffers(draft, existing);

  /** Shared by every text field on the matcher. */
  const field = (
    id: string,
    label: string,
    value: string,
    onChange: (next: string) => void,
    placeholder: string,
    mono = false,
  ) => (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={mono ? "font-mono text-xs" : undefined}
      />
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={guard.onOpenChange}>
      {/* The dialog itself does not scroll: it is a flex column with a fixed
          header, one scrolling middle, and a footer pinned to the bottom, so
          "Create" stays in view. `flex`/`p-0`/`gap-0` override DialogContent's
          grid and padding. */}
      <DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
        <DialogHeader className="shrink-0 px-6 pb-4 pt-6">
          <DialogTitle>
            {editing ? "Edit guardrail" : "New guardrail"}
          </DialogTitle>
          <DialogDescription>
            {editing
              ? "A change reaches every machine on its next sync."
              : "It starts in Observe, counting what it would stop. Switch it to Hold or Block on its row when you are ready."}
          </DialogDescription>
          {prefill ? <DraftedFromRule prefill={prefill} /> : null}
        </DialogHeader>

        {/* Three questions in the order a person asks them: what it catches,
            what it tells the agent, what to run instead. Flags, tokens and
            paths sit under More options, which opens by itself on a rule that
            already uses one of them. */}
        <div className="flex-1 space-y-5 overflow-y-auto px-6 pb-6">
          {/* Chosen once, at creation, and frozen afterwards. The families are
              separate matcher shapes and a machine routes a rule by which
              predicate it carries, so switching one is a different rule, not
              an edit. */}
          <div className="space-y-1.5">
            <Label>It catches</Label>
            <SegmentedGroup
              label="It catches"
              options={[
                { key: "command", label: "A command" },
                { key: "file", label: "A file write" },
                { key: "mcp", label: "An MCP tool" },
              ].map((option) => ({
                ...option,
                title: editing
                  ? "This can't change once the rule exists."
                  : undefined,
              }))}
              active={draft.kind}
              disabled={editing}
              tone="raised"
              onSelect={(kind) => set({ kind: kind as MatcherDraft["kind"] })}
            />
          </div>

          {draft.kind === "mcp" ? (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-3">
                {field(
                  "gr-mcptool",
                  "Tool",
                  draft.mcpTool,
                  (v) => set({ mcpTool: v }),
                  "merge_pull_request",
                  true,
                )}
                {field(
                  "gr-mcpserver",
                  "Server, optional",
                  draft.mcpServer,
                  (v) => set({ mcpServer: v }),
                  "github",
                  true,
                )}
              </div>
              {/* Why the server is optional: Cursor never names it. */}
              <p className="text-xs text-text-secondary">
                The tool&apos;s name as its server declares it. Cursor never
                names the server, so there the tool name alone decides.
              </p>
              <label
                htmlFor="gr-writessql"
                className="flex cursor-pointer items-start gap-2.5 pt-1"
              >
                <Checkbox
                  id="gr-writessql"
                  className="mt-0.5 shrink-0"
                  checked={draft.writesSql}
                  onCheckedChange={(checked) =>
                    set({ writesSql: checked === true })
                  }
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block text-sm leading-none text-text-primary">
                    Only SQL that writes
                  </span>
                  <span className="block text-xs leading-relaxed text-text-tertiary">
                    Lets SELECT, EXPLAIN and SHOW through.
                  </span>
                </span>
              </label>
            </div>
          ) : draft.kind === "file" ? (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label>Which tool</Label>
                <SegmentedGroup
                  label="Which tool"
                  options={[
                    { key: "", label: "Either" },
                    { key: "Write", label: "Write" },
                    { key: "Edit", label: "Edit" },
                  ]}
                  active={draft.tool}
                  tone="raised"
                  onSelect={(tool) =>
                    set({ tool: tool as MatcherDraft["tool"] })
                  }
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                {field(
                  "gr-pathglob",
                  "Paths it catches",
                  draft.pathGlob,
                  (v) => set({ pathGlob: v }),
                  "**/.env **/.env.*",
                  true,
                )}
                {field(
                  "gr-notpathglob",
                  "Except these",
                  draft.notPathGlob,
                  (v) => set({ notPathGlob: v }),
                  "**/.env.example",
                  true,
                )}
              </div>
              {/* Globs, never regexes: these run inside PreToolUse on every
                  file write in everyone's session. */}
              <p className="text-xs text-text-secondary">
                Globs, separated by spaces.{" "}
                <code className="font-mono">**</code> crosses folders,{" "}
                <code className="font-mono">*</code> does not, and the
                exceptions win.
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="grid grid-cols-3 gap-3">
                {field(
                  "gr-program",
                  "Program",
                  draft.program,
                  (v) => set({ program: v }),
                  "git",
                )}
                {field(
                  "gr-argv",
                  "Subcommand",
                  draft.argv,
                  (v) => set({ argv: v }),
                  "checkout",
                )}
                {field(
                  "gr-flags",
                  "Flags",
                  draft.flags,
                  (v) => set({ flags: v }),
                  "-r -f",
                )}
              </div>
              <MatcherPreview draft={draft} />
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="gr-title">What it tells the agent</Label>
            <Input
              id="gr-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Never bulk-revert a shared worktree"
              /* Same reason as `gr-remedy`: its dropdown covers the control
                 under it, and no rule's sentence is worth autofilling. */
              autoComplete="off"
            />
            {/* The rule's text, not the matcher restated: the person already
                knows the command; the consequence is what the agent needs. */}
            <p className="text-xs text-text-secondary">
              Say what goes wrong, not the command.
            </p>
          </div>

          {prefill ? (
            <AppliesIn
              spaces={ruleSpaces}
              spaceId={spaceId}
              onChange={setSpaceId}
            />
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="gr-remedy">
              What to run instead{" "}
              <span className="font-normal text-text-tertiary">optional</span>
            </Label>
            <Input
              id="gr-remedy"
              value={remedyRun}
              onChange={(e) => setRemedyRun(e.target.value)}
              placeholder="git stash push -u -- {{targets}}"
              className="font-mono text-xs"
              /* The browser's saved-value dropdown for this box would cover
                 the sentence field below it. */
              autoComplete="off"
            />
            {/* Named apart from the command above it, which owns the label. */}
            <Input
              aria-label="What that does"
              value={remedyDoes}
              onChange={(e) => setRemedyDoes(e.target.value)}
              placeholder="What that does, in one sentence"
              autoComplete="off"
            />
            {/* A remedy is optional, and is the difference between a rule
                people follow and one they route around. */}
            <p className="text-xs text-text-secondary">
              Gives the agent a safe next step.{" "}
              <code className="font-mono">{"{{targets}}"}</code> stands for the
              paths the command named.
            </p>
          </div>

          {/* Behind one disclosure, and not behind a decision. These
              separate a rule that can be promoted from one that fires on
              everything, but most rules need none of them. MCP rules carry no
              paths, so they get no fold. */}
          {draft.kind === "mcp" ? null : (
            <div className="overflow-hidden rounded-lg border border-border">
              <button
                type="button"
                onClick={() => setMoreOpen((prev) => !prev)}
                aria-expanded={moreOpen}
                className="flex w-full items-center gap-1.5 px-3 py-2.5 text-left text-sm font-medium text-text-secondary transition-colors duration-fast ease-apple hover:bg-neutral-50 hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ChevronRight
                  className={cn(
                    "size-4 transition-transform duration-base ease-collapse",
                    moreOpen && "rotate-90",
                  )}
                  aria-hidden="true"
                />
                More options
                <span className="ml-auto text-xs font-normal text-text-tertiary">
                  {draft.kind === "command" ? "Flags and paths" : "Paths"}
                </span>
              </button>
              {/* The body unfolds on the same curve the chevron turns on - a
                  panel that snaps open under a chevron that eases round is
                  two components pretending to be one. */}
              <AnimatePresence initial={false}>
                {moreOpen ? (
                  <motion.div
                    key="more-options"
                    initial={
                      reducedMotion ? { opacity: 0 } : { opacity: 0, height: 0 }
                    }
                    animate={{ opacity: 1, height: "auto" }}
                    exit={
                      reducedMotion ? { opacity: 0 } : { opacity: 0, height: 0 }
                    }
                    transition={springOrFade(SPRING_FAST, reducedMotion)}
                    className="overflow-hidden"
                  >
                    <div className="space-y-5 border-t border-border px-3 py-3">
                      {draft.kind === "command" ? (
                        <div className="space-y-2">
                          <div className="grid grid-cols-2 gap-3">
                            {field(
                              "gr-anyflags",
                              "Any of these flags",
                              draft.anyFlags,
                              (v) => set({ anyFlags: v }),
                              "--force -f",
                            )}
                            {field(
                              "gr-notflags",
                              "None of these flags",
                              draft.notFlags,
                              (v) => set({ notFlags: v }),
                              "--create-only",
                            )}
                            {field(
                              "gr-aftertoken",
                              "Only after this token",
                              draft.afterToken,
                              (v) => set({ afterToken: v }),
                              "--",
                            )}
                            {field(
                              "gr-minpositional",
                              "And at least this many paths",
                              draft.minPositional,
                              (v) => set({ minPositional: v }),
                              "1",
                            )}
                          </div>
                          {/* The measured reason these exist: a fixed
                              `checkout --` prefix missed 11 of the 37 real
                              invocations because the `--` moves. */}
                          <p className="text-xs text-text-secondary">
                            The token can sit anywhere, so{" "}
                            <code className="font-mono">
                              git checkout main -- f
                            </code>{" "}
                            is caught too.
                          </p>
                        </div>
                      ) : null}

                      {/* "Only when it points at": the boxes name places, so
                          the label is a sentence they complete. One column so
                          the definitions never truncate. Sentence case via
                          `sentenceCase`, not Tailwind's `capitalize`. */}
                      <div className="space-y-2.5">
                        <Label>Only when it points at</Label>
                        <div className="space-y-2.5">
                          {TARGET_CLASSES.map((bucket) => (
                            <label
                              key={bucket}
                              className="flex cursor-pointer items-start gap-2.5"
                            >
                              <Checkbox
                                className="mt-0.5 shrink-0"
                                checked={draft.buckets.includes(bucket)}
                                onCheckedChange={(checked) =>
                                  set({
                                    buckets: checked
                                      ? [...draft.buckets, bucket]
                                      : draft.buckets.filter(
                                          (b) => b !== bucket,
                                        ),
                                  })
                                }
                              />
                              <span className="min-w-0 space-y-0.5">
                                <span className="block text-sm leading-none text-text-primary">
                                  {sentenceCase(
                                    BUCKET_STYLE[bucket]?.label ?? bucket,
                                  )}
                                </span>
                                {BUCKET_STYLE[bucket]?.hint ? (
                                  <span className="block font-mono text-2xs leading-relaxed text-text-tertiary">
                                    {BUCKET_STYLE[bucket]?.hint}
                                  </span>
                                ) : null}
                              </span>
                            </label>
                          ))}
                        </div>
                        {/* Two rules a checkbox cannot show: only the most
                            serious path counts, and a command with no path
                            (`npm publish`) is "unresolved", so ticking only
                            source trees on one of those means it never fires. */}
                        <p className="text-xs leading-relaxed text-text-secondary">
                          Leave them all off to catch it anywhere. A command
                          that names no path, like{" "}
                          <code className="font-mono">npm publish</code>, counts
                          as unresolved.
                        </p>
                      </div>
                    </div>
                  </motion.div>
                ) : null}
              </AnimatePresence>
            </div>
          )}

          {editingLiveRule ? (
            <p className="rounded-lg border border-border bg-neutral-100 p-3 text-xs leading-relaxed text-text-secondary">
              This rule is refusing commands now, so a change to what it catches
              reaches every machine on its next sync.
            </p>
          ) : null}

          {/* Said before the button is pressed, in words a person can act
              on, rather than the server's validation message. */}
          {shownError !== null ? (
            <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs leading-relaxed text-destructive">
              {shownError}
            </p>
          ) : null}

          {willResetLadder ? (
            <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs leading-relaxed text-destructive">
              Changing what this catches clears the count behind it, which
              described the old pattern. Its mode stays as it is.
            </p>
          ) : null}
        </div>

        {/* A way out that is not the corner X. */}
        <DialogFooter className="shrink-0 gap-2 border-t border-border bg-card px-6 py-4">
          <Button
            variant="secondary"
            onClick={guard.requestClose}
            disabled={pending}
          >
            Cancel
          </Button>
          {/* The disabled button carries the reason: the matcher error is held
              back until the boxes are touched, so a fresh form would otherwise
              have a dead button with no explanation. A `title` on a disabled
              button never shows, so it is a `disabledReason`. */}
          <Button
            variant="primary"
            onClick={submit}
            disabled={!canSubmit || pending}
            disabledReason={
              canSubmit || pending
                ? undefined
                : title.trim() === ""
                  ? "Give it a sentence to show whoever it stops."
                  : (formError ?? undefined)
            }
          >
            {pending ? "Saving…" : editing ? "Save" : "Create in Observe"}
          </Button>
        </DialogFooter>
        <DiscardDraftDialog {...guard.confirmProps} />
      </DialogContent>
    </Dialog>
  );
}

/**
 * The confirm names the consequence and its timing, because neither is
 * obvious: deleting an armed rule stops refusals on machines that are not this
 * one, and it does not happen until each of them next syncs.
 */
function DeleteGuardrailDialog({
  guardrail,
  open,
  onOpenChange,
}: {
  guardrail: Guardrail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const remove = useDeleteGuardrail();
  const enforcing = guardrail.mode !== "OBSERVE";

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete “{guardrail.title}”?</AlertDialogTitle>
          <AlertDialogDescription>
            {enforcing
              ? "This rule is enforcing right now. Deleting it stops it refusing anything, on every machine here, from that machine's next sync onward."
              : "This rule is in Observe, so nothing stops being refused."}{" "}
            {guardrail._count.fires > 0
              ? `The ${guardrail._count.fires} ${guardrail._count.fires === 1 ? "fire" : "fires"} it has already recorded stay on record, so "we removed it because it was noisy" is still something you can check later.`
              : "It has recorded nothing, so nothing is lost."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            // A delete that looks like a primary action is a delete somebody
            // clicks by muscle memory.
            variant="destructive"
            disabled={remove.isPending}
            onClick={(event) => {
              // The dialog's own close would race the mutation; let the
              // `onSuccess` invalidation land first.
              event.preventDefault();
              remove.mutate(guardrail.id, {
                onSuccess: () => onOpenChange(false),
              });
            }}
          >
            {remove.isPending ? "Deleting…" : "Delete"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function NewGuardrailButton() {
  const [open, setOpen] = useState(false);

  return (
    <>
      {/* The page's one primary: the library's "+ Add" rows are ghost. */}
      <Button variant="primary" onClick={() => setOpen(true)}>
        <Plus className="h-4 w-4" />
        New guardrail
      </Button>
      {open ? <GuardrailDialog open onOpenChange={setOpen} /> : null}
    </>
  );
}

/**
 * One order, and a mode change can never move a row. The server sorts by mode
 * and `updatedAt`, which both change when a rule is armed, so the row a
 * person pressed would jump away.
 *
 * `createdAt` is the one key nothing on the row edits, so the only movement is
 * a rule arriving or leaving. Newest first. Sorted here, so a refetch racing
 * an optimistic write cannot reorder it.
 */
function byNewest(a: Guardrail, b: Guardrail): number {
  return b.createdAt.localeCompare(a.createdAt);
}

/**
 * The table's shape while the first fetch is in flight, at its real geometry
 * so the page does not jump when the rules arrive. It borrows the real frame
 * and draws placeholders only where the data goes: the ladder's is `h-7` and
 * 189px wide.
 */
function GuardrailsSkeleton() {
  return (
    <GuardrailsTableFrame
      summary={<Skeleton className="h-3 w-24" />}
      withNotes={false}
    >
      {[0, 1, 2].map((row) => (
        <tr key={row} className="h-11 border-b border-border">
          {/* The chevron, centred in its `size-6` hit area. */}
          <td className="pl-3">
            <div className="flex size-6 items-center justify-center">
              <Skeleton className="size-3.5 rounded-md" />
            </div>
          </td>
          <td className="pr-4">
            <Skeleton className="h-3 w-3/4" />
          </td>
          <td className="pr-6">
            <Skeleton className="h-3.5 w-2/3" />
          </td>
          {/* Seen: the right-aligned count. */}
          <td className={cn("pr-6", SEEN_CELL)}>
            <div className="flex justify-end">
              <Skeleton className="h-3.5 w-5" />
            </div>
          </td>
          <td className="pr-2">
            <Skeleton className="h-7 w-[189px]" />
          </td>
          {/* The ⋯ is invisible at rest, so its placeholder is too. */}
          <td />
        </tr>
      ))}
    </GuardrailsTableFrame>
  );
}

/**
 * Which machines here can actually refuse anything. Renders when a machine is
 * behind, names how many, and is absent otherwise.
 *
 * The fire ledger cannot answer this: an older CLI wrote block fires while
 * discarding the blocking result. The reported CLI version is the signal.
 *
 * Three outcomes: nobody reporting, somebody behind, and somebody with no
 * version. That last is why `cliEnforcesGuardrails` is tri-state: a machine
 * we cannot read is never counted as current.
 */
function EnforcementReach() {
  const { data } = useMachineVersions();

  // Nothing while it loads: a warning that flashes on every page load is noise.
  if (!data) return null;

  const machines = data.machines;
  const verdicts = machines.map((machine) =>
    cliEnforcesGuardrails(machine.cliVersion),
  );
  const behind = verdicts.filter((verdict) => verdict === false).length;
  const unknown = verdicts.filter((verdict) => verdict === null).length;

  if (machines.length > 0 && behind === 0 && unknown === 0) return null;

  /* A warning banner: this only appears when something is wrong now. */
  return (
    <div className="flex items-start gap-2 rounded-lg border border-chart-4/30 bg-chart-4/5 px-3 py-2.5">
      <AlertTriangle
        className="mt-0.5 size-3.5 shrink-0 text-chart-4"
        aria-hidden="true"
      />
      <p className="text-xs leading-relaxed text-text-secondary">
        {machines.length === 0 ? (
          <>
            No machine here has reported yet, so this page cannot tell whether a
            rule in Hold or Block refuses anything. Refusing happens on the
            machine, not here.
          </>
        ) : (
          <>
            {behind > 0 ? (
              <>
                {behind} of {machines.length}{" "}
                {machines.length === 1 ? "machine runs" : "machines run"} a
                Harbor CLI older than {ENFORCING_CLI_VERSION} and{" "}
                <span className="text-text-primary">refuse nothing</span>,
                however this page reads.{" "}
              </>
            ) : null}
            {unknown > 0 ? (
              <>
                {unknown} reported no CLI version, so this page cannot tell what{" "}
                {unknown === 1 ? "it refuses" : "they refuse"}.
              </>
            ) : null}
          </>
        )}
      </p>
    </div>
  );
}

/** The draft "Enforce this" hands over in router state, if it is one. */
function enforceDraftFrom(state: unknown): GuardrailDraft | null {
  const enforce = (state as { enforce?: GuardrailDraft } | null)?.enforce;
  return enforce && typeof enforce.conventionId === "string" ? enforce : null;
}

/**
 * The table of the workspace's guardrails.
 *
 * `table-fixed`: in auto layout a cell grows to fit its content, so `truncate`
 * on the rule's sentence would do nothing. Fixed layout takes widths from the
 * `<col>`s and gives the sentence whatever is left.
 */
function GuardrailsTable({
  rows,
  statByKey,
  commandById,
}: {
  rows: readonly Guardrail[];
  statByKey: ReadonlyMap<string, GuardrailStat>;
  /** The library's name for each built-in id. */
  commandById: ReadonlyMap<string, string>;
}) {
  /**
   * The Mode column is as wide as its widest row needs. 208px is the ladder
   * (189px) plus the cell's `pr-2`. A row with a note beside its ladder
   * ("off for 2 people") needs about 130px more, so the wider column applies
   * only when some row has one. `min-w` grows by the same amount, so the
   * sentence keeps its 150px floor either way.
   */
  const withNotes = rows.some((row) =>
    hasLadderNotes(row, statByKey.get(row.matcher.id)),
  );
  const blocking = rows.filter((row) => row.mode !== "OBSERVE").length;
  const observing = rows.length - blocking;
  const summary = [
    blocking > 0 ? `${blocking} blocking` : null,
    observing > 0 ? `${observing} observing` : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");

  return (
    <GuardrailsTableFrame summary={summary} withNotes={withNotes}>
      {rows.map((guardrail) => (
        <GuardrailRow
          key={guardrail.id}
          guardrail={guardrail}
          command={commandById.get(guardrail.matcher.id)}
          stat={statByKey.get(guardrail.matcher.id)}
        />
      ))}
    </GuardrailsTableFrame>
  );
}

/**
 * The table's frame: its heading, card, columns and column heads, around
 * whatever rows it is given.
 *
 * Shared by the loaded table and its skeleton, so the two cannot disagree
 * about a column's width and the page cannot jump on load.
 */
function GuardrailsTableFrame({
  summary,
  withNotes,
  children,
}: {
  /** "2 blocking · 1 observing", or its placeholder while loading. */
  summary: React.ReactNode;
  /** Whether any row prints notes beside its ladder (see the Mode column). */
  withNotes: boolean;
  children: React.ReactNode;
}) {
  const headingId = useId();

  return (
    <section aria-labelledby={headingId}>
      <div className="mb-2 flex items-baseline gap-2">
        <h2 id={headingId} className={sectionTitleClass}>
          On now
        </h2>
        <div className="text-xs tabular-nums text-text-tertiary">{summary}</div>
      </div>
      {/* A card that owns a region of the screen is `rounded-2xl`. No drop
          shadow: the border already separates it from the page. Below `min-w`
          it scrolls inside its own box rather than pushing the page
          sideways. */}
      <div className="overflow-hidden rounded-2xl border border-border bg-card">
        <div className="overflow-x-auto">
          <table
            className={cn(
              "w-full table-fixed border-collapse text-left",
              withNotes ? "lg:min-w-[900px]" : "lg:min-w-[772px]",
            )}
          >
            {/* Below `lg` the command shares the width with what the agent is
                told, and Mode keeps the ladder's width alone (the notes
                truncate), so 768px does not scroll. */}
            {/* From `xl` the chevron and the command are 300px together, the
                Library's command column, so "Tells the agent" starts at one x
                down the page. At `lg` it stays 210: wider would push the
                table past a 1024px window with the sidebar open. */}
            <colgroup>
              <col className="w-9" />
              <col className="lg:w-[210px] xl:w-[264px]" />
              <col />
              <col className="hidden w-[124px] lg:table-column" />
              <col className={cn("w-[208px]", withNotes && "lg:w-[336px]")} />
              <col className="w-11" />
            </colgroup>
            {/* A quiet sentence-case head row on the card with one hairline
                under it, as every table in the app heads its columns. */}
            <thead>
              <tr className="border-b border-border/60 [&>th]:overflow-hidden [&>th]:text-ellipsis [&>th]:whitespace-nowrap [&>th]:py-2.5 [&>th]:label-tech [&>th]:text-text-tertiary">
                <th />
                <th scope="col" className="pr-4">
                  Command
                </th>
                <th scope="col" className="pr-4">
                  Tells the agent
                </th>
                {/* The head says what the number counts and over what window:
                    every match a machine reported, in any mode (an Observe
                    match stopped nobody, so not "Stopped"), over the whole
                    ledger. */}
                <th
                  scope="col"
                  className={cn("pr-6 text-right", SEEN_CELL)}
                  title="Every match a machine reported, in any mode, since the first. A floor: a machine that is offline reports when it is back."
                >
                  Seen, all time
                </th>
                <th scope="col" className="pr-2">
                  Mode
                </th>
                <th />
              </tr>
            </thead>
            {/* `last:border-b-0`: the card's own border already draws that
                line, and two hairlines 1px apart is a seam. */}
            <tbody className="[&>tr:last-child]:border-b-0">{children}</tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

/**
 * Nothing on yet. A slot the size of one row, pointing at the library below it.
 *
 * The empty state is a dashed `rounded-2xl` box, so it reads as the table's
 * outline waiting to be filled.
 */
function NothingOn() {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className={cn("mb-2", sectionTitleClass)}>
        On now
      </h2>
      <div className="flex items-center gap-3 rounded-2xl border border-dashed border-border px-4 py-4">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-neutral-100">
          <ShieldCheck
            className="size-4 text-text-tertiary"
            aria-hidden="true"
          />
        </div>
        <p className="text-xs leading-relaxed text-text-secondary">
          Nothing is on yet. Add a command from the library below, and each
          machine refuses it from its next sync.
        </p>
      </div>
    </section>
  );
}

function GuardrailsPage() {
  const {
    data: guardrails,
    isLoading,
    isError,
    isFetching,
    refetch,
  } = useGuardrails();
  // A failed read says so rather than drawing "Nothing is on yet".
  // `!guardrails` keeps a failed background refetch on the rows it had.
  const rulesFailed = isError && !guardrails;
  const { data: stats } = useGuardrailStats();
  const location = useLocation();
  const navigate = useNavigate();
  // "Enforce this" on /knowledge lands here with its draft in router state.
  const [enforce, setEnforce] = useState<GuardrailDraft | null>(() =>
    enforceDraftFrom(location.state),
  );
  // Consumed once: a reload or a Back must not reopen a form the person
  // already saved or closed, and history state survives both.
  useEffect(() => {
    if (enforceDraftFrom(location.state) === null) return;
    navigate(location.pathname, { replace: true, state: null });
  }, [location.state, location.pathname, navigate]);

  const allRows = useMemo(
    () => [...(guardrails ?? [])].sort(byNewest),
    [guardrails],
  );
  // Rule B's list has its own section; the On now table is one rule per row.
  const approvedList = findApprovedList(allRows);
  // Drafting from a sentence needs a model key; without one the box is hidden.
  const draftsAvailable = useGuardrailDraftsAvailable();
  const rows = useMemo(
    () => allRows.filter((row) => row !== approvedList),
    [allRows, approvedList],
  );
  const statByKey = useMemo(
    () => new Map(stats?.map((s) => [s.candidateKey, s]) ?? []),
    [stats],
  );

  const { data: library } = useGuardrailLibrary();
  const commandById = useMemo(
    () => new Map(library?.map((entry) => [entry.id, entry.command]) ?? []),
    [library],
  );
  const feed = useSuggestionFeed();

  return (
    <ContextPage
      title="Guardrails"
      description="Commands your agents are never allowed to run, each with the reason they are told when one is stopped."
      actions={<NewGuardrailButton />}
    >
      {enforce ? (
        <GuardrailDialog
          key={enforce.conventionId}
          prefill={enforce}
          open
          onOpenChange={(next) => {
            if (!next) setEnforce(null);
          }}
        />
      ) : null}
      {/* Two questions, in reading order: what is on, then what could be.
          One column at the page's section gap (`pageRhythm.sections`);
          `ContextPage`'s own gap is the one under the title. */}
      <div className={cn("flex flex-col", pageRhythm.sections)}>
        {rows.some((row) => row.mode !== "OBSERVE") && <EnforcementReach />}
        {draftsAvailable && <IntentBar describe={matcherTitle} />}
        {isLoading ? (
          <GuardrailsSkeleton />
        ) : rulesFailed ? (
          <LoadError
            what="guardrails"
            onRetry={() => refetch()}
            retrying={isFetching}
          />
        ) : rows.length > 0 ? (
          <GuardrailsTable
            rows={rows}
            statByKey={statByKey}
            commandById={commandById}
          />
        ) : (
          <NothingOn />
        )}
        {isLoading || rulesFailed ? null : (
          <ApprovedServers guardrail={approvedList} />
        )}
        {/* The library waits on the same read: with no rows it would mark every
          command off and offer to add the ones already blocking. */}
        {rulesFailed ? null : (
          <GuardrailLibrary guardrails={rows} feed={feed} />
        )}
      </div>
    </ContextPage>
  );
}

export default function GuardrailsRoute() {
  return <GuardrailsPage />;
}
