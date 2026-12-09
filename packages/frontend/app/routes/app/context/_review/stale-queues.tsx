/**
 * The stale-rule queue: rules that agents have not received for a full window.
 *
 * Only the pruning lane is drawn. A corpus that only grows degrades what gets
 * served, and this lane reaches rules that no repo signal can touch, since it
 * needs only usage and time. The API still returns `data.verification`, which
 * is not rendered. The lane-overlap check stays as an assertion.
 */
import { useState } from "react";

import { EyeOff, HelpCircle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import {
  instrumentSentence,
  KIND_LABELS,
  ownerLabel,
  partitionPruning,
  VERB_LABELS,
  verbsForLane,
  type QueueLane,
  type QueueVerb,
} from "./queue-copy";
import { compactAge } from "./row-meta";
import {
  useConfirmQueueRow,
  useKeepQueueRow,
  useContextQueues,
  useRetireQueueRow,
  type ContextQueueRow,
} from "../../../../lib/api/context-queues";
import {
  GroupHeader,
  ROW_CLASS,
  ROW_TITLE_CLASS,
} from "../_components/harbor-page";

/**
 * How many rows a lane shows before it asks.
 *
 * Capped, not collapsed: the rows stay visible without burying the review
 * queue below them, and the rest is one click away.
 */
const LANE_PREVIEW = 4;

/** What each verb promises, in the reader's words. */
const VERB_TITLES: Record<QueueVerb, string> = {
  retire:
    "Archive it. Agents stop getting it, and it stays readable in Knowledge.",
  confirm: "Confirm it is still true. The review clock restarts.",
  keep: "Keep it, even though nobody has used it. It is no longer suggested for archiving.",
};

interface RowActions {
  /** Verbs this reader may run on this row, already permission-filtered. */
  verbsFor: (row: ContextQueueRow) => QueueVerb[];
  run: (row: ContextQueueRow, verb: QueueVerb) => void;
  busyId: string | null;
}

/** One row of a lane. Its tooltip is keyed on the verb, not the lane. */
function QueueRow({
  row,
  actions,
}: {
  row: ContextQueueRow;
  actions: RowActions;
}) {
  const verbs = actions.verbsFor(row);
  const isBusy = actions.busyId === row.id;

  return (
    // One 36px line: the rule, then its meta in 12px tertiary, then the age
    // and the verbs on the right.
    <li className={ROW_CLASS}>
      <p className={ROW_TITLE_CLASS}>{row.title}</p>
      <p className="min-w-0 flex-1 truncate text-xs text-text-tertiary">
        {KIND_LABELS[row.kind]} · {row.scopeLevel} · {ownerLabel(row)} ·{" "}
        {row.evidence}
      </p>
      <div className="flex shrink-0 items-center gap-1">
        <span
          className="whitespace-nowrap text-xs text-text-tertiary"
          title={
            row.lastReviewedAt
              ? `Last reviewed ${row.lastReviewedAt}`
              : "Never reviewed"
          }
        >
          {row.ageDays}d
          {row.lastCitedAt ? ` · cited ${compactAge(row.lastCitedAt)} ago` : ""}
        </span>
        {verbs.map((verb) => (
          <Button
            key={verb}
            // Archiving stops agents getting it: the red ghost before any
            // confirm. Keep and Confirm are neutral.
            variant="ghost"
            size="sm"
            className={cn("h-7 px-2 text-xs")}
            disabled={isBusy}
            onClick={() => actions.run(row, verb)}
            // The title is per VERB, not per lane. It was per lane while each
            // lane had exactly one verb; the pruning lane has two now, and a
            // Keep button captioned "Stop serving this rule" is the worst
            // available sentence on this page.
            title={VERB_TITLES[verb]}
          >
            {VERB_LABELS[verb]}
          </Button>
        ))}
      </div>
    </li>
  );
}

/**
 * One lane. An empty lane does not draw a card.
 *
 * The caller drops it, not this component, because the surviving lane has to
 * stop being half-width when it is alone, which is a grid decision one level
 * up.
 */
function Lane({
  icon,
  title,
  claim,
  rows,
  actions,
  window,
}: {
  icon: React.ReactNode;
  title: string;
  claim: string;
  rows: ContextQueueRow[];
  actions: RowActions;
  /** The instrument window, on the lane whose claim it bounds. */
  window?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? rows : rows.slice(0, LANE_PREVIEW);

  return (
    // A muted group header, not a card (KM_LOOK_SPEC.md).
    <section aria-label={title} className="flex flex-col gap-0.5">
      <GroupHeader
        as="h3"
        label={
          <span className="flex items-center gap-1.5">
            {icon}
            {title}
          </span>
        }
        count={rows.length}
      />
      {/* The lane's claim, stated. A queue whose premise is unwritten is a list. */}
      <p className="px-3 pt-1 text-xs text-text-tertiary">{claim}</p>
      {/* The window sits here, not over both lanes: it only bounds a negative
          claim ("nobody served this"), which lives in this lane. */}
      {window && <p className="px-3 text-xs text-text-tertiary">{window}</p>}
      <ul className="mt-1">
        {shown.map((row) => (
          <QueueRow key={row.id} row={row} actions={actions} />
        ))}
      </ul>
      {rows.length > LANE_PREVIEW && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setExpanded((prev) => !prev)}
          className="h-7 w-fit px-3 text-xs text-text-tertiary"
        >
          {expanded ? "Show fewer" : `Show all ${rows.length}`}
        </Button>
      )}
    </section>
  );
}

interface QueueActions {
  editable: (row: ContextQueueRow) => boolean;
  run: (row: ContextQueueRow, verb: QueueVerb) => void;
  busyId: string | null;
}

/** The verbs, wired once for the whole section. */
function useQueueActions(): QueueActions {
  const confirmRow = useConfirmQueueRow();
  const keepRow = useKeepQueueRow();
  const retireRow = useRetireQueueRow();

  const pending =
    [confirmRow, keepRow, retireRow].find((m) => m.isPending)?.variables ??
    null;

  return {
    editable: () => true,
    run: (row, verb) => {
      // `keep` and `confirm` are the same WRITE (`lastReviewedAt = now`) under
      // two labels, because the two lanes ask different questions of the same
      // stamp. They are still two mutations, because the answer each lane owes
      // the reader afterwards is not the same sentence. Only `retire` writes
      // anything different.
      const mutation =
        verb === "retire" ? retireRow : verb === "keep" ? keepRow : confirmRow;
      mutation.mutate({ row, args: undefined });
    },
    busyId: pending?.row.id ?? null,
  };
}

/**
 * Bind the section's actions to ONE lane's verbs.
 *
 * The lane decides which verbs exist; the reader's access decides whether they
 * are offered. Composed in this order so an unpermitted reader sees no control
 * at all rather than a disabled one - a greyed button on somebody else's rule
 * is a prompt to ask why.
 */
function laneActions(actions: QueueActions, lane: QueueLane): RowActions {
  return {
    verbsFor: (row) => (actions.editable(row) ? verbsForLane(lane) : []),
    run: actions.run,
    busyId: actions.busyId,
  };
}

export function StaleQueuesSection() {
  const { data } = useContextQueues();
  const actions = useQueueActions();

  if (!data) return null;

  const { prunable, unmeasured } = partitionPruning(
    data.pruning,
    data.instrument.since,
  );
  // `data.verification` is deliberately not counted. See the header.
  const total = prunable.length + unmeasured.length;
  if (total === 0) return null;

  return (
    // No `mb-6`. `HarborPage` owns the gap between its children, and the
    // pinned chrome below adds its own top padding - the margin was a third
    // opinion about the same seam.
    <section className="flex flex-col gap-2">
      <h2 className="px-3 text-sm font-medium text-text-secondary">
        Rules time has caught up with
        <span className="ml-2 text-xs font-normal text-text-tertiary">
          {total} to look at
        </span>
      </h2>
      {/* One lane needs no columns, and an empty one draws nothing. */}
      {prunable.length > 0 && (
        <Lane
          icon={<EyeOff className="h-3.5 w-3.5" aria-hidden />}
          title="Nobody uses this"
          claim="No agent has received these in 30 days. Longest silent first."
          rows={prunable}
          actions={laneActions(actions, "pruning")}
          // The window travels with the verdict - "never served" is only ever
          // a claim about a period something was watching.
          window={instrumentSentence(data.instrument.since)}
        />
      )}
      {/* Shown rather than filtered away: if the server's predicate stops
          keeping this empty, the break must be visible. These rows are never
          presented as prunable. */}
      {unmeasured.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <GroupHeader
            as="h3"
            label={
              <span className="flex items-center gap-1.5">
                <HelpCircle className="h-3.5 w-3.5" aria-hidden />
                Cannot be judged yet
              </span>
            }
            count={unmeasured.length}
          />
          <p className="px-3 pt-1 text-xs text-text-tertiary">
            These are here because we cannot say whether anybody used them, not
            because nobody did.
          </p>
          {/* When nothing has been recorded, every row lands in this group and
              the pruning lane is not drawn, so this sentence is the only
              explanation. A lane holding rows carries its own window. */}
          {data.instrument.since === null && (
            <p className="px-3 text-xs text-text-tertiary">
              {instrumentSentence(null)}
            </p>
          )}
          {/* No verbs here: `retire` is not allowed on a row nothing was
              measuring, and `confirm` would not move it. */}
          <ul className="mt-1">
            {unmeasured.map((row) => (
              <QueueRow
                key={row.id}
                row={row}
                actions={laneActions(actions, "unmeasured")}
              />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
