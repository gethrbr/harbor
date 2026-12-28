import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { formatDistanceStrict, formatDistanceToNow } from "date-fns";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { AlertTriangle, ChevronRight } from "lucide-react";
import { useLocation, useNavigate } from "react-router";

import { ListError } from "@/components/km/list-error";
import { SKELETON_BAR } from "@/components/km/list-skeleton";
import { type ListSort, sortRows } from "@/components/km/list-sort";
import {
  LIST_GRID,
  LIST_ROW,
  LIST_ROW_OPEN,
  ListGroupHead,
  PAGE_CARD,
  PAGE_EDGE,
  PAGE_GUTTER,
  PAGE_TAB_COUNT,
  PageScroll,
  PageTabRow,
  pageTabClass,
} from "@/components/km/page-frame";
import { usePageListKeys } from "@/components/km/page-list-keys";
import {
  PANE_ACTION,
  PaneBody,
  PaneFooter,
  PaneSection,
  PaneSummary,
  PaneTitle,
} from "@/components/km/pane-frame";
import { PageBar } from "@/components/km/parts";
import { SidePane, SidePaneLayout } from "@/components/km/side-pane";
import { DiscardDraftDialog } from "@/components/shared/discard-draft-dialog";
import { StatRow } from "@/components/shared/stat-row";
import { WhyDisabled } from "@/components/shared/why-disabled";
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
import { Badge } from "@/components/ui/badge";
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
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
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
  targetWords,
  useCreateGuardrail,
  useDeleteGuardrail,
  useGuardrailDraftsAvailable,
  useGuardrailFires,
  useGuardrailLibrary,
  useGuardrails,
  useApprovedServers,
  useGuardrailStats,
  useSetGuardrailMode,
  useUpdateGuardrail,
} from "@/lib/api/guardrails";
import { useMachineVersions } from "@/lib/api/machine-versions";
import { KM_NAMES, KM_ONE, kmMany, upperFirst } from "@/lib/constants/km-names";
import { GUARDRAIL_PICKUP } from "@/lib/edition-copy";
import { SPRING_FAST, springOrFade } from "@/lib/motion";
import { thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

import {
  ApprovedServers,
  findApprovedList,
} from "./_guardrails/approved-servers";
import { CommandCheckButton } from "./_guardrails/command-check";
import {
  COMMAND_COLS,
  REASON_CELL,
  RemedyCommand,
  ROW_OPENER,
  ROW_TALL,
  WHERE_CELL,
  WithCode,
} from "./_guardrails/detail-pane";
import { IntentBar, useIntentDrafter } from "./_guardrails/intent-drafter";
import {
  type CommandSort,
  GuardrailLibrary,
  type LibraryView,
  modeRank,
} from "./_guardrails/library";
import {
  type RanAgainstRule,
  useRanAgainstRules,
} from "./_guardrails/ran-against-rules";
import { ModeMenu } from "./_guardrails/status";
import { useSuggestionFeed } from "./_guardrails/suggested-guardrails";
import { useUrlFilter } from "./_kb/url-filter";

export function meta() {
  return [{ title: "Blocked commands | Harbor" }];
}

/**
 * One colour, and it means one thing. Amber is a fire that would have
 * destroyed something that does not come back (`source`, `home`); every other
 * bucket stays in the line's grey, told apart by its words.
 * Green or teal would read as "good" or "ours", which regenerable output is
 * not. `tone` colours only the counts under What it caught.
 */
const BUCKET_STYLE: Record<
  string,
  { tone?: string; label: string; hint?: string }
> = {
  source: {
    tone: "text-status-warning",
    label: "source trees",
    hint: "src/ app/ packages/ prisma/ docs/ migrations/ scripts/",
  },
  home: {
    tone: "text-status-warning",
    label: "agent home",
    hint: "~  $HOME  .harbor  .claude  .codex  .cursor",
  },
  unknown: {
    label: "unresolved paths",
    hint: "a path still holding a $VAR, or a command naming no path at all",
  },
  other: {
    label: "other paths",
    hint: "a real path matching none of the others",
  },
  build: {
    label: "build output",
    hint: "dist/ build/ out/ node_modules/ .next/ coverage/ target/  ·  .log .tgz .map",
  },
  scratch: {
    label: "scratch",
    hint: "/tmp/ scratchpad/ .cache/ /var/folders/  ·  any tmp or temp dir",
  },
  unclassified: { label: "unclassified" },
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
  /**
   * `tone` colours the chosen rung only; `row` is the same colour for the
   * small ladder on a list row: a tinted fill and the rung's own ink.
   */
  { text: string; short: string; tone: string; row: string }
> = {
  // Grey: watching is not an action.
  OBSERVE: {
    text: "Observing",
    short: "Observe",
    tone: "data-[state=active]:text-text-primary",
    row: "data-[state=active]:bg-accent data-[state=active]:text-text-primary",
  },
  // Amber: Hold stops the call for a person, so the column reads as a
  // traffic light. Red: Block refuses it.
  HOLD: {
    text: "Holding",
    short: "Hold",
    tone: "data-[state=active]:text-status-warning",
    row: "data-[state=active]:bg-status-warning/15 data-[state=active]:text-status-warning",
  },
  BLOCK: {
    text: "Blocking",
    short: "Block",
    tone: "data-[state=active]:text-status-danger",
    row: "data-[state=active]:bg-status-danger/15 data-[state=active]:text-status-danger",
  },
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
    `Tool ${matcher.mcpTool}` +
    (matcher.mcpServer ? ` · on ${matcher.mcpServer}` : "") +
    (matcher.writesSql ? " · only SQL that writes" : "")
  );
}

/** The approved-servers list (rule B) as one line. */
function approvedText(matcher: McpApprovedMatcher): string {
  const count = matcher.mcpApproved.length;
  return `Tool servers · ${count} approved`;
}

/** What a rule catches, in one line: the same words its row on Blocked commands shows. */
export function matcherTitle(matcher: GuardrailMatcher): string {
  if (isMcpMatcher(matcher)) return mcpText(matcher);
  if (isMcpApprovedMatcher(matcher)) return approvedText(matcher);
  const bucketSuffix = matcher.targetClass?.length
    ? ` · only at ${targetWords(matcher.targetClass)}`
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
    ? ` · only at ${targetWords(matcher.targetClass)}`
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
        <span className="text-status-warning">
          {unrecoverable} unrecoverable
        </span>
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

/** "30d" reads "the last 30 days"; anything else is shown as stored. */
function windowWords(window: string): string {
  const days = /^(\d+)d$/.exec(window)?.[1];
  if (!days) return window;
  return days === "1" ? "the last day" : `the last ${days} days`;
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
            text: "It has not stopped anything since you changed it. The older counts are for what it used to catch.",
            caution: false,
          }
        : {
            text: "It has not stopped anything yet. That is fine: most rules are for something that has not happened yet.",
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
      text: "When it stops a command, it does not suggest a safe one to run instead. Add one under Edit so the agent knows what to do.",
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
            note.caution ? "text-status-warning" : "text-text-secondary",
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
 * The ladder as shadcn `Tabs`, in the row it governs.
 *
 * Colour is consequence: Block's chosen pill is `destructive` and Hold's is
 * amber, so the Mode column reads as a traffic light. Observe is the group's
 * raised capsule (`tone="raised"`), because watching is not an action. A title
 * on every rung says what it does to a call.
 *
 * It sits next to what it changes, not in the actions menu. No rung is
 * locked. It renders the control only; captions live in `LadderRowNotes`.
 *
 * `inRow` is the same control on a row of On now, 24px high, with the same
 * traffic light as a tinted fill (decided 2026-12-08): Observe grey, Hold
 * amber, Block red, so the list says at a glance what each rule does.
 */
function ModeLadder({
  guardrail,
  inRow = false,
  className,
}: {
  guardrail: Guardrail;
  /** Drawn on the list's row, small, the chosen rung as a tinted fill. */
  inRow?: boolean;
  className?: string;
}): React.ReactElement {
  const setMode = useSetGuardrailMode();

  return (
    <Tabs
      value={guardrail.mode}
      className={cn("shrink-0", className)}
      // Manual: an arrow key moves focus only, so walking from Observe to
      // Block never writes Hold on the way past.
      activationMode="manual"
      /**
       * Deliberately never disabled while the write runs. The mutation is
       * optimistic, so `guardrail.mode` is already the mode being pressed;
       * greying the control out would make the chosen rung look broken. A
       * second press before the first answers simply re-targets.
       */
      onValueChange={(key) =>
        setMode.mutate({
          guardrailId: guardrail.id,
          mode: key as GuardrailMode,
        })
      }
    >
      <TabsList
        aria-label={`Mode for ${guardrail.title}`}
        className={
          inRow
            ? "h-6 rounded-md border border-border bg-transparent p-0"
            : "h-7 p-0.5"
        }
      >
        {MODES.map((mode) => (
          <TabsTrigger
            key={mode}
            value={mode}
            title={MODE_MEANS[mode]}
            className={cn(
              "text-xs text-text-tertiary hover:text-text-primary",
              inRow
                ? cn(
                    "h-full rounded-none px-2 font-normal first:rounded-l-[5px] last:rounded-r-[5px] data-[state=active]:shadow-none",
                    MODE_BADGE[mode].row,
                  )
                : cn("h-6 px-2.5", MODE_BADGE[mode].tone),
            )}
          >
            {MODE_BADGE[mode].short}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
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
      className="min-w-0 truncate text-2xs text-text-primary"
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
  const hint = key !== null && guardrail.mode === "OBSERVE";
  if (lines.length === 0 && !hint) return null;
  return (
    <div className="mt-2 space-y-1.5">
      {lines.map((line) => (
        <p key={line} className="text-xs leading-relaxed text-text-secondary">
          {line}
        </p>
      ))}
      {hint ? (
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
            <span key={bucket}>
              <span className={cn(!reads && BUCKET_STYLE[bucket]?.tone)}>
                {count}
              </span>{" "}
              {BUCKET_STYLE[bucket]?.label ?? bucket}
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

/** "Seen 12 times", for the Where column of a command that is on. */
function seenWords(fires: number): string {
  if (fires === 0) return "Not seen yet";
  return `Seen ${fires.toLocaleString()} ${fires === 1 ? "time" : "times"}`;
}

/**
 * One blocked command on one line, in the app's list look: the command,
 * what the agent is told, how often it was seen, and its mode. The mode is
 * changed right on the row (Observe, Hold, Block); Edit and Delete are in the
 * pane the row opens.
 */
function GuardrailRow({
  guardrail,
  command,
  stat,
  open,
  onOpen,
}: {
  guardrail: Guardrail;
  /** How the library names it, for one added from there. */
  command: string | undefined;
  stat: GuardrailStat | undefined;
  /** This one is in the pane beside the list. */
  open: boolean;
  onOpen: () => void;
}): React.ReactElement {
  const fires = stat?.fires ?? 0;
  return (
    // The whole row opens the pane; the command is its one tab stop.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions
    <li
      onClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest("button, [role=menu]")
        )
          return;
        onOpen();
      }}
      className={cn(
        LIST_ROW,
        LIST_GRID,
        COMMAND_COLS,
        ROW_TALL,
        "cursor-pointer",
        open && LIST_ROW_OPEN,
      )}
    >
      {/* The command is what a reader scans for ("is `git push --force`
          on?"), and it reads the same as its library row. A hand-written
          rule shows what it matches instead. */}
      <button
        type="button"
        data-list-row=""
        onClick={onOpen}
        aria-current={open ? "true" : undefined}
        aria-label={`Details for ${guardrail.title}`}
        className={ROW_OPENER}
      >
        {command ? (
          <span
            className="truncate font-mono text-xs font-medium text-text-primary"
            title={matcherTitle(guardrail.matcher)}
          >
            {command}
          </span>
        ) : (
          <MatcherLine matcher={guardrail.matcher} />
        )}
      </button>
      {/* What the agent is told, and where, when it is one Space's. */}
      <span className="flex min-w-0 items-center gap-2">
        {guardrail.space ? (
          <Badge
            variant="outline"
            className="shrink-0 font-normal text-text-tertiary"
            title={`Refuses only in projects linked to ${guardrail.space.name}`}
          >
            {guardrail.space.name}
          </Badge>
        ) : null}
        <span className={REASON_CELL} title={guardrail.title}>
          {guardrail.title}
        </span>
        {/* What needs a second look, after the words it is about. */}
        <NotSentToMachines guardrail={guardrail} />
        <SwitchedOffLocally guardrail={guardrail} stat={stat} />
        <PeopleSaidCounts stat={stat} />
      </span>
      {/* "Seen", never "stopped": a match in Observe stopped nobody, and a
          machine that is offline reports when it is back. Grey either way:
          what a match would have destroyed is in the pane. */}
      <p
        className={cn(
          WHERE_CELL,
          "truncate text-xs tabular-nums",
          fires === 0 ? "text-text-tertiary" : "text-text-secondary",
        )}
        title="Every match a machine reported, in any mode, since the first. A machine that is offline reports when it is back."
      >
        {seenWords(fires)}
      </p>
      <span className="flex min-w-0 items-center">
        {/* The same dot and word as every row on the page; pressing it
            changes the mode. */}
        <ModeMenu guardrail={guardrail} label={command ?? guardrail.title} />
      </span>
    </li>
  );
}

/**
 * One guardrail, opened beside the table: its mode, what the agent is told,
 * what it was caught doing, what people said, and Edit and Delete.
 */
function GuardrailPane({
  guardrail,
  command,
  stat,
  onClose,
}: {
  guardrail: Guardrail;
  command: string | undefined;
  stat: GuardrailStat | undefined;
  onClose: () => void;
}) {
  // Mounted only while open, so each dialog initialises its state from the
  // rule as it is NOW.
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const badge = MODE_BADGE[guardrail.mode];
  const ordered =
    stat && stat.fires > 0
      ? [...TARGET_CLASSES, "unclassified" as const]
          .map((bucket) => ({ bucket, count: stat.byTargetClass[bucket] ?? 0 }))
          .filter((slice) => slice.count > 0)
      : [];

  return (
    <SidePane
      label={guardrail.title}
      kind={upperFirst(KM_ONE.blocked)}
      status={badge.text}
      onClose={onClose}
      escape={!editing && !deleting}
    >
      <PaneBody>
        {command ? (
          <PaneTitle mono>{command}</PaneTitle>
        ) : (
          <PaneTitle>
            <MatcherLine matcher={guardrail.matcher} />
          </PaneTitle>
        )}
        {guardrail.space ? (
          <PaneSummary>
            Refuses only in projects linked to {guardrail.space.name}
          </PaneSummary>
        ) : null}

        {/* Mode sits first: it is what changes what an agent meets. */}
        <PaneSection title="Mode">
          <div className="flex flex-col gap-2">
            <ModeLadder guardrail={guardrail} />
            <p className="text-xs leading-relaxed text-text-secondary">
              {MODE_MEANS[guardrail.mode]}
            </p>
            <LadderNotes guardrail={guardrail} stat={stat} />
          </div>
        </PaneSection>

        <PaneSection title="Tells the agent">
          <p className="text-sm leading-relaxed text-text-primary">
            {guardrail.title}
          </p>
        </PaneSection>

        {guardrail.remedy ? (
          <PaneSection title="Offers instead">
            <div className="flex flex-col gap-1.5">
              <RemedyCommand
                run={guardrail.remedy.run}
                className="block break-all font-mono text-xs text-text-primary"
              />
              {guardrail.remedy.does ? (
                <p className="text-xs text-text-secondary">
                  <WithCode text={guardrail.remedy.does} />
                </p>
              ) : null}
            </div>
          </PaneSection>
        ) : null}

        <PaneSection title="Seen">
          {/* `stat &&` narrows the type; `ordered` is empty without one. */}
          {stat && ordered.length > 0 ? (
            <CaughtSection
              stat={stat}
              ordered={ordered}
              reads={readsOnly(guardrail.matcher)}
            />
          ) : (
            <p className="text-xs text-text-secondary">
              Nothing stopped yet. That does not mean the rule is not needed.
            </p>
          )}
          <PeopleSaid guardrail={guardrail} stat={stat} />
        </PaneSection>

        {guardrail.evidence ? (
          // A floor, and it says so: one replay over the transcripts still on
          // one machine, and transcripts rotate.
          <p className="mt-5 text-2xs text-text-tertiary">
            {guardrail.mode === "OBSERVE"
              ? "Looking back, your agents ran this "
              : "Turned on after your agents ran this "}
            {guardrail.evidence.fires} times in {guardrail.evidence.sessions}{" "}
            sessions over {windowWords(guardrail.evidence.window)}, at least.
            Now {badge.text.toLowerCase()}.
          </p>
        ) : null}
      </PaneBody>

      <PaneFooter
        end={
          <Button
            variant="secondary"
            className={PANE_ACTION}
            onClick={() => setDeleting(true)}
          >
            Delete
          </Button>
        }
      >
        <Button
          variant="outline"
          className={PANE_ACTION}
          onClick={() => setEditing(true)}
        >
          Edit
        </Button>
      </PaneFooter>

      {editing ? (
        <GuardrailDialog guardrail={guardrail} open onOpenChange={setEditing} />
      ) : null}
      {deleting ? (
        <DeleteGuardrailDialog
          guardrail={guardrail}
          open
          onOpenChange={(next) => {
            setDeleting(next);
          }}
        />
      ) : null}
    </SidePane>
  );
}

/** A one-of-a-few choice in the dialog, drawn as shadcn `Tabs`. */
function ChoiceTabs({
  label,
  options,
  value,
  onChange,
  disabled,
  title,
}: {
  label: string;
  options: ReadonlyArray<{ key: string; label: string }>;
  value: string;
  onChange: (key: string) => void;
  disabled?: boolean;
  title?: string;
}): React.ReactElement {
  return (
    <Tabs value={value} onValueChange={onChange}>
      <TabsList aria-label={label} className="h-8" title={title}>
        {options.map((option) => (
          <TabsTrigger
            key={option.key}
            value={option.key}
            disabled={disabled}
            className="h-[26px] px-2.5 text-xs text-text-tertiary hover:text-text-primary data-[state=active]:text-text-primary"
          >
            {option.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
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
        Type it as you would in a terminal. It is caught inside an npm script
        too.
      </p>
    );
  }

  return (
    <p className="text-xs text-text-secondary">
      Catches <span className="font-mono text-text-primary">{line}</span>, even
      inside an npm script.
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
      <p className="text-xs text-text-secondary">Applies in every project.</p>
    );
  }
  if (spaces.length === 1) {
    return (
      <p className="text-xs text-text-secondary">
        Applies in {only.name}, in the projects linked to that Space.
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
        A {KM_ONE.blocked} applies in one Space. This rule is filed in{" "}
        {spaces.length}, so pick the one whose projects should refuse it.
      </p>
    </div>
  );
}

/**
 * What happens when an agent tries a new rule's command, in the words a
 * person would use. The same three modes the rule's row offers (Block, Hold,
 * Observe), without their names.
 */
const ACTIONS: ReadonlyArray<{
  mode: GuardrailMode;
  label: string;
  detail: string;
}> = [
  {
    mode: "BLOCK",
    label: "Block it",
    detail: "The agent is stopped and told why.",
  },
  {
    mode: "HOLD",
    label: "Ask me first",
    detail: "The agent waits until you say yes or no.",
  },
  {
    mode: "OBSERVE",
    label: "Just tell me when it happens",
    detail: "Nothing is stopped. Harbor counts each time it runs.",
  },
];

/** The dialog's button for each choice: it names what pressing it does. */
const ACTION_BUTTON: Record<GuardrailMode, string> = {
  BLOCK: "Block it",
  HOLD: "Ask me first",
  OBSERVE: "Start counting",
};

/**
 * A command line as the dialog's one box splits it: the first word is the
 * program, words starting with "-" are flags (except "--", which is a word),
 * and the rest are its words.
 */
function splitCommandLine(line: string): {
  program: string;
  argv: string[];
  flags: string[];
} {
  const [program = "", ...rest] = line.trim().split(/\s+/).filter(Boolean);
  const isFlag = (token: string) => token.startsWith("-") && token !== "--";
  return {
    program,
    argv: rest.filter((token) => !isFlag(token)),
    flags: rest.filter(isFlag),
  };
}

/** A command an agent ran, to open the dialog on as a new rule (Threads' "Always ask me"). */
export interface GuardrailFromCommand {
  command: string;
  title: string;
  /** What the dialog's choice starts on. */
  mode: GuardrailMode;
}

export function GuardrailDialog({
  guardrail,
  prefill,
  fromCommand,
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
  /**
   * A NEW rule for a command an agent ran, from a chat on Threads: the box
   * holds the command and the choice starts on `mode`. Never combined with
   * `guardrail` or `prefill`.
   */
  fromCommand?: GuardrailFromCommand;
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
    existing ??
    (prefill?.matcher
      ? { id: "", ...prefill.matcher }
      : fromCommand
        ? { id: "", ...splitCommandLine(fromCommand.command) }
        : undefined);
  /**
   * The matcher boxes stay editable on an armed rule. The dialog says, right
   * above them, when the edit reaches the agents.
   */
  const editingLiveRule = editing && guardrail.mode !== "OBSERVE";

  const [title, setTitle] = useState(
    guardrail?.title ?? prefill?.title ?? fromCommand?.title ?? "",
  );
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
      draft.buckets.length > 0 ||
      draft.kind !== "command" ||
      (guardrail?.remedy ?? null) !== null,
  );
  const [remedyRun, setRemedyRun] = useState(guardrail?.remedy?.run ?? "");
  const [remedyDoes, setRemedyDoes] = useState(guardrail?.remedy?.does ?? "");
  /**
   * New rules only: what happens when an agent tries it. The rule is stored
   * in Observe as before, then Block or Ask me first moves it up through the
   * same mode change its row makes (`PATCH /:id/mode`).
   */
  const [action, setAction] = useState<GuardrailMode>(
    fromCommand?.mode ?? "BLOCK",
  );
  /** The command as one line, kept in step with the stored program, words and flags. */
  const [commandLine, setCommandLine] = useState(() =>
    // A command from a chat reads as the agent ran it, not reordered.
    fromCommand
      ? fromCommand.command.trim().split(/\s+/).join(" ")
      : commandText({
          program: draft.program,
          argv: splitTokens(draft.argv),
          flags: splitTokens(draft.flags),
        }),
  );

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

  // Block and Ask me first say what happened through the mode change's own
  // toast, so the create step stays quiet for them.
  const create = useCreateGuardrail({ quiet: action !== "OBSERVE" });
  const update = useUpdateGuardrail();
  const setMode = useSetGuardrailMode();
  const pending = create.isPending || update.isPending;

  /**
   * The one command box, split the way the three boxes it replaced were
   * filled: the first word is the program, words starting with "-" are flags
   * (except "--", which is a word), and the rest are its words.
   */
  const onCommandLine = (line: string) => {
    setCommandLine(line);
    const { program, argv, flags } = splitCommandLine(line);
    set({ program, argv: argv.join(" "), flags: flags.join(" ") });
  };

  const matcherError = matcherDraftError(draft);
  /** The half a remedy cannot do without, said rather than discarded. */
  const remedyError =
    remedyDoes.trim() !== "" && remedyRun.trim() === ""
      ? "Add the command to run instead. The sentence alone gives the agent nothing to run."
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
        {
          onSuccess: (created) => {
            if (action !== "OBSERVE") {
              setMode.mutate({ guardrailId: created.id, mode: action });
            }
            onOpenChange(false);
          },
        },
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
            {editing ? `Edit ${KM_ONE.blocked}` : `New ${KM_ONE.blocked}`}
          </DialogTitle>
          <DialogDescription>
            {editing
              ? `A change reaches your agents on ${thisComputer()} ${GUARDRAIL_PICKUP}.`
              : `Your agents on ${thisComputer()} follow it ${GUARDRAIL_PICKUP}.`}
          </DialogDescription>
          {prefill ? <DraftedFromRule prefill={prefill} /> : null}
        </DialogHeader>

        {/* Two questions a person can answer without knowing how a rule is
            stored: what the agents must never run, and what happens when one
            tries. Flags, paths, files, tool servers and the command to run
            instead sit under More options, which opens by itself on a rule
            that already uses one of them. */}
        <div className="flex-1 space-y-5 overflow-y-auto px-6 pb-6">
          {draft.kind === "mcp" ? (
            <div className="space-y-1.5">
              <Label>Which tool should your agents never call?</Label>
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
            </div>
          ) : draft.kind === "file" ? (
            <div className="space-y-1.5">
              <Label>Which files should your agents never write?</Label>
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <Label>Which tool</Label>
                  {/* Radix tabs need a non-empty value, so "Either" (no
                      tool) travels as "either". */}
                  <ChoiceTabs
                    label="Which tool"
                    options={[
                      { key: "either", label: "Either" },
                      { key: "Write", label: "Write" },
                      { key: "Edit", label: "Edit" },
                    ]}
                    value={draft.tool === "" ? "either" : draft.tool}
                    onChange={(tool) =>
                      set({
                        tool: (tool === "either"
                          ? ""
                          : tool) as MatcherDraft["tool"],
                      })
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
            </div>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor="gr-command">
                What should your agents never run?
              </Label>
              {/* One box for the whole command. It is split into the same
                  program, words and flags the rule has always stored. */}
              <Input
                id="gr-command"
                value={commandLine}
                onChange={(e) => onCommandLine(e.target.value)}
                placeholder="git push --force"
                className="font-mono text-xs"
                autoComplete="off"
              />
              <MatcherPreview draft={draft} />
            </div>
          )}

          {editing ? null : (
            <div className="space-y-1.5">
              <Label id="gr-action-label">When an agent tries it</Label>
              <div
                role="radiogroup"
                aria-labelledby="gr-action-label"
                className="space-y-1.5"
              >
                {ACTIONS.map((choice) => (
                  <button
                    key={choice.mode}
                    type="button"
                    role="radio"
                    aria-checked={action === choice.mode}
                    onClick={() => setAction(choice.mode)}
                    className={cn(
                      "grid w-full grid-cols-[14px_minmax(0,1fr)] items-center gap-3 rounded-lg border-[0.5px] px-3 py-2 text-left transition-[border-color,background-color] duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      action === choice.mode
                        ? "border-input bg-neutral-100"
                        : "border-border hover:bg-accent",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "size-3.5 rounded-full border",
                        action === choice.mode
                          ? "border-[4px] border-foreground"
                          : "border-input",
                      )}
                    />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium text-text-primary">
                        {choice.label}
                      </span>
                      <span className="block text-xs text-text-secondary">
                        {choice.detail}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="gr-title">What it tells the agent</Label>
            <Input
              id="gr-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Never bulk-revert a shared worktree"
              /* No rule's sentence is worth autofilling, and the browser's
                 dropdown would cover the control under it. */
              autoComplete="off"
            />
            {/* The rule's text, not the command restated: the person already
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

          {/* Behind one disclosure, and not behind a decision: most rules need
              none of these. */}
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
            </button>
            {/* The body unfolds on the same curve the chevron turns on. */}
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
                    {/* Chosen once, at creation, and frozen afterwards: a
                        machine routes a rule by which kind it is, so switching
                        one is a different rule, not an edit. */}
                    <div className="space-y-1.5">
                      <Label>It stops</Label>
                      <ChoiceTabs
                        label="It stops"
                        options={[
                          { key: "command", label: "A command" },
                          { key: "file", label: "A file write" },
                          { key: "mcp", label: "A tool server's tool" },
                        ]}
                        value={draft.kind}
                        disabled={editing}
                        title={
                          editing
                            ? "This can't change once the rule exists."
                            : undefined
                        }
                        onChange={(kind) =>
                          set({ kind: kind as MatcherDraft["kind"] })
                        }
                      />
                    </div>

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
                        `sentenceCase`, not Tailwind's `capitalize`. A tool
                        server's tool names no paths, so it gets none. */}
                    {draft.kind === "mcp" ? null : (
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
                    )}

                    <div className="space-y-1.5">
                      <Label htmlFor="gr-remedy">
                        What to run instead{" "}
                        <span className="font-normal text-text-tertiary">
                          optional
                        </span>
                      </Label>
                      <Input
                        id="gr-remedy"
                        value={remedyRun}
                        onChange={(e) => setRemedyRun(e.target.value)}
                        placeholder="git stash push -u -- {{targets}}"
                        className="font-mono text-xs"
                        autoComplete="off"
                      />
                      {/* Named apart from the command above it, which owns
                          the label. */}
                      <Input
                        aria-label="What that does"
                        value={remedyDoes}
                        onChange={(e) => setRemedyDoes(e.target.value)}
                        placeholder="What that does, in one sentence"
                        autoComplete="off"
                      />
                      <p className="text-xs text-text-secondary">
                        Gives the agent a safe next step.{" "}
                        <code className="font-mono">{"{{targets}}"}</code> is
                        replaced by the paths the stopped command named.
                      </p>
                    </div>
                  </div>
                </motion.div>
              ) : null}
            </AnimatePresence>
          </div>

          {editingLiveRule ? (
            <p className="rounded-lg border border-border bg-neutral-100 p-3 text-xs leading-relaxed text-text-secondary">
              This rule is refusing commands now, so a change to what it catches
              reaches your agents {GUARDRAIL_PICKUP}.
            </p>
          ) : null}

          {/* Said before the button is pressed, in words a person can act
              on, rather than the server's validation message. */}
          {shownError !== null ? (
            <p className="rounded-lg border border-border bg-muted p-3 text-xs leading-relaxed text-text-primary">
              {shownError}
            </p>
          ) : null}

          {willResetLadder ? (
            <p className="rounded-lg border border-border bg-muted p-3 text-xs leading-relaxed text-text-primary">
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
          {/* The disabled button says why: the matcher error is held back
              until the boxes are touched, so a fresh form would otherwise have
              a dead button with no explanation. */}
          <WhyDisabled
            reason={
              canSubmit || pending
                ? undefined
                : title.trim() === ""
                  ? "Give it a sentence to show whoever it stops."
                  : (formError ?? undefined)
            }
          >
            <Button
              variant="default"
              onClick={submit}
              disabled={!canSubmit || pending}
            >
              {pending ? "Saving…" : editing ? "Save" : ACTION_BUTTON[action]}
            </Button>
          </WhyDisabled>
        </DialogFooter>
        <DiscardDraftDialog {...guard.confirmProps} />
      </DialogContent>
    </Dialog>
  );
}

/**
 * The confirm names the consequence and its timing, because neither is
 * obvious: deleting an armed rule stops refusals, and the agents pick that
 * up in the background, not at once.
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
              ? `This rule is refusing commands right now. Deleting it lets your agents run them again ${GUARDRAIL_PICKUP}.`
              : "This rule is in Observe, so nothing stops being refused."}{" "}
            {guardrail._count.fires > 0
              ? `The ${guardrail._count.fires} ${guardrail._count.fires === 1 ? "fire" : "fires"} it has already recorded stay on record, so "we removed it because it was noisy" is still something you can check later.`
              : "It has recorded nothing, so nothing is lost."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            // Grey, as Linear does it: the button's word says it deletes
            // (decided 2026-12-08: delete looks as it does in Linear).
            variant="secondary"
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
      <Button
        variant="default"
        size="sm"
        className="h-7 flex-none px-2.5 text-xs"
        onClick={() => setOpen(true)}
      >
        New {KM_ONE.blocked}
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
 * The On now group's shape while the first fetch is in flight, at its real
 * geometry so the page does not jump when the rules arrive.
 */
function GuardrailsSkeleton(): React.ReactElement {
  return (
    <div aria-hidden>
      <ListGroupHead label="On now" />
      {[0, 1, 2].map((row) => (
        <div key={row} className={cn(LIST_ROW, LIST_GRID, COMMAND_COLS)}>
          <Skeleton className={cn(SKELETON_BAR, "w-3/4")} />
          <Skeleton className={cn(SKELETON_BAR, "w-2/3")} />
          <div className={WHERE_CELL}>
            <Skeleton className={cn(SKELETON_BAR, "w-20")} />
          </div>
          <Skeleton className="h-6 w-40 rounded-md" />
        </div>
      ))}
    </div>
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

  /* One warning line under the page's note: only when something is wrong now. */
  return (
    <div
      className={cn(
        PAGE_GUTTER,
        "flex flex-none items-start gap-2 border-b border-border py-2.5",
      )}
    >
      <AlertTriangle
        className="mt-0.5 size-3.5 shrink-0 text-status-warning"
        aria-hidden="true"
      />
      <p className="text-sm leading-5 text-text-secondary">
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

/** Whether a command that is on matches the words in the search box. */
function matchesSearch(
  guardrail: Guardrail,
  command: string | undefined,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  return [guardrail.title, command ?? "", matcherTitle(guardrail.matcher)].some(
    (text) => text.toLowerCase().includes(needle),
  );
}

/**
 * The commands that are on now, as the first group of the page's list, and
 * the one open in the pane beside it.
 */
export function GuardrailsTable({
  rows,
  shown: unsorted = rows,
  statByKey,
  commandById,
  sort = { col: null, dir: "asc" },
  openFirst = null,
}: {
  rows: readonly Guardrail[];
  /** The rule whose pane opens first: `?rule=<id>`, a chat's link to the rule that stopped a call. */
  openFirst?: string | null;
  /** The rows the search leaves in the list; every row when not given. */
  shown?: readonly Guardrail[];
  statByKey: ReadonlyMap<string, GuardrailStat>;
  /** The library's name for each built-in id. */
  commandById: ReadonlyMap<string, string>;
  /** The order the list's heads set. */
  sort?: ListSort<CommandSort>;
}): React.ReactElement {
  const shown = sortRows(unsorted, sort, {
    command: (row) =>
      commandById.get(row.matcher.id) ?? matcherTitle(row.matcher),
    tells: (row) => row.title,
    where: (row) => statByKey.get(row.matcher.id)?.fires ?? 0,
    status: (row) => modeRank(row.mode),
  });
  const [openId, setOpenId] = useState<string | null>(openFirst);
  const prevOpenFirstRef = useRef<string | null>(openFirst);
  useEffect(() => {
    if (openFirst === prevOpenFirstRef.current) return;
    prevOpenFirstRef.current = openFirst;
    if (openFirst) setOpenId(openFirst);
  }, [openFirst]);
  const closePane = useCallback(() => setOpenId(null), []);
  // One deleted while open closes its pane with it.
  const opened = rows.find((row) => row.id === openId) ?? null;

  return (
    <>
      {shown.length > 0 ? (
        <section aria-label="On now">
          <ListGroupHead label="On now" count={shown.length} />
          <ul>
            {shown.map((guardrail) => (
              <GuardrailRow
                key={guardrail.id}
                guardrail={guardrail}
                command={commandById.get(guardrail.matcher.id)}
                stat={statByKey.get(guardrail.matcher.id)}
                open={guardrail.id === openId}
                onOpen={() => setOpenId(guardrail.id)}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {opened ? (
        <GuardrailPane
          key={opened.id}
          guardrail={opened}
          command={commandById.get(opened.matcher.id)}
          stat={statByKey.get(opened.matcher.id)}
          onClose={closePane}
        />
      ) : null}
    </>
  );
}

/** A stable empty list, so the library's memo does not rebuild while it loads. */
const NO_RAN: readonly RanAgainstRule[] = [];

function GuardrailsPage(): React.ReactElement {
  // J, K and the arrows walk the commands, yours and the library's alike.
  usePageListKeys({ opens: true });
  // The sentence bar sits on top; the pane it opens sits beside the list.
  const drafter = useIntentDrafter(matcherTitle);
  const {
    data: guardrails,
    isLoading,
    isError,
    isFetching,
    refetch,
  } = useGuardrails();
  // A failed read says so rather than drawing "None on yet".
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
  // Rule B's list has its own group; On now is one rule per row.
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
  // What your agents ran though a rule says not to, from this Mac's scan.
  const { data: ranData } = useRanAgainstRules();
  const ran = ranData ?? NO_RAN;
  // `?tab=mcp` is the MCP servers half; anything else is the commands.
  const tabParam = useUrlFilter("tab");
  const tab: "commands" | "mcp" = tabParam.value === "mcp" ? "mcp" : "commands";
  const { data: serverView } = useApprovedServers();
  const allowedServers =
    approvedList && isMcpApprovedMatcher(approvedList.matcher)
      ? approvedList.matcher.mcpApproved.length
      : 0;
  // The rows the MCP tab lists: Harbor, each allowed server, each other one seen.
  const serverCount = isLoading
    ? null
    : 1 +
      allowedServers +
      (approvedList ? (serverView?.offList.length ?? 0) : 0);

  /**
   * On now, the list's first group. A search narrows it as it narrows the
   * library; a chosen category shows that category alone, where a command
   * that is on already says so in its Status.
   */
  const onNow = ({ query, narrowed, sort }: LibraryView): React.ReactNode => {
    if (isLoading) return <GuardrailsSkeleton />;
    const shown = narrowed
      ? []
      : rows.filter((row) =>
          matchesSearch(row, commandById.get(row.matcher.id), query),
        );
    // Null with nothing to list, so the library can say nothing matches.
    if (shown.length === 0) return null;
    return (
      <GuardrailsTable
        rows={rows}
        shown={shown}
        statByKey={statByKey}
        commandById={commandById}
        sort={sort}
        openFirst={new URLSearchParams(location.search).get("rule")}
      />
    );
  };
  const nameOf = (rule: string): string => commandById.get(rule) ?? rule;

  return (
    <>
      <PageBar title={KM_NAMES.blocked} />
      <h1 className="sr-only">{KM_NAMES.blocked}</h1>
      {/* Two equal halves of the page, one click apart: commands your agents
          run, and the MCP servers they call (decided 2026-12-09: the servers
          were buried under every command). The tab row is inside the side
          pane layout, so an open command's pane stands full height under the
          page bar, its head on the tab row's line (`side-pane.tsx`). */}
      <SidePaneLayout>
        <PageTabRow label="What Harbor stops">
          <button
            type="button"
            aria-pressed={tab === "commands"}
            onClick={() => tabParam.set(null)}
            className={pageTabClass(tab === "commands")}
          >
            Commands{" "}
            <span className={PAGE_TAB_COUNT}>
              {isLoading ? "" : rows.length.toLocaleString("en-US")}
            </span>
            {isLoading ? null : <span className={PAGE_TAB_COUNT}>on</span>}
          </button>
          <button
            type="button"
            aria-pressed={tab === "mcp"}
            onClick={() => tabParam.set("mcp")}
            className={pageTabClass(tab === "mcp")}
          >
            MCP servers{" "}
            <span className={PAGE_TAB_COUNT}>
              {serverCount === null ? "" : serverCount.toLocaleString("en-US")}
            </span>
          </button>
        </PageTabRow>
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
        {/* The library waits on the same read: with no rows it would mark every
          command off and offer to add the ones already blocking. */}
        {rulesFailed ? (
          <PageScroll>
            <div className="pt-2">
              <ListError
                className="px-4"
                what={kmMany("blocked")}
                onRetry={() => refetch()}
                retrying={isFetching}
              />
            </div>
          </PageScroll>
        ) : (
          <>
            {/* Saying it in a sentence is the first way in: on top, its own card. */}
            {draftsAvailable && tab === "commands" && (
              <div className={cn(PAGE_EDGE, "flex-none pt-4")}>
                <div className={cn(PAGE_CARD, "p-4")}>
                  <IntentBar drafter={drafter} />
                </div>
              </div>
            )}
            {tab === "mcp" ? (
              <SidePaneLayout>
                <PageScroll>
                  {isLoading ? (
                    <GuardrailsSkeleton />
                  ) : (
                    <ApprovedServers guardrail={approvedList} />
                  )}
                </PageScroll>
              </SidePaneLayout>
            ) : (
              <GuardrailLibrary
                guardrails={rows}
                feed={feed}
                ran={ran}
                onCount={isLoading ? null : rows.length}
                tools={
                  // `harbor check`: ask about one command before an agent
                  // tries it, in a popover so it never pushes the list down.
                  <CommandCheckButton nameOf={nameOf} />
                }
                action={<NewGuardrailButton />}
                note={
                  rows.some((row) => row.mode !== "OBSERVE") ? (
                    <EnforcementReach />
                  ) : null
                }
                lead={onNow}
                pane={drafter.pane}
              />
            )}
          </>
        )}
      </SidePaneLayout>
    </>
  );
}

export default function GuardrailsRoute(): React.ReactElement {
  return <GuardrailsPage />;
}
