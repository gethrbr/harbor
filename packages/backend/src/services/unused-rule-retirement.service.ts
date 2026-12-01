/**
 * Unused-rule retirement: the plan someone with manage rights is shown before
 * anything is retired.
 *
 * The policy lives in `lib/kg/unused-rule-policy.ts`.
 *
 * This service is the IO half: it loads the rules, the guardrail citations, the
 * Space activity and the coverage window, and hands each rule to the predicate.
 * It decides nothing. The weekly sweep calls `planForWorkspace` and then
 * archives what comes back, which is what makes the number in the dialog and
 * the rows that leave recall the same answer to the same question.
 *
 * The preview is the dry run. There is no second code path that
 * estimates.
 *
 * It reads every ACTIVE rule in the workspace rather than a narrowed `WHERE
 * lastServedAt < cutoff`, deliberately: the exempt counts are the honest half
 * of this screen. "38 would be retired, 12 more are exempt" is what tells a
 * person the policy is bounded, and a query that filtered first could not say
 * where the 12 went. A workspace's rule count is in the hundreds; the sweep
 * gets the indexed query when it needs one.
 */
import {
  ConventionStatus,
  LearningKind,
  type ContextScopeLevel,
  type Prisma,
  type PrismaClient,
} from '@prisma/client';

import { conventionAtomKey, factAtomKey } from '@/lib/kg/atom-keys';
import { appendRetirementEvent } from '@/lib/kg/corpus-ledger';
import {
  classifyRule,
  coverageAvailableFrom,
  windowCanAnswer,
  type ServeWindow,
  type UnusedExemption,
  type UnusedRetireDays,
  type UnusedRuleCandidate,
} from '@/lib/kg/unused-rule-policy';
import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';

import { BaseService } from './base.service';
import { serviceRegistry } from './service-registry';

type UnusedRuleClient = PrismaClient | Prisma.TransactionClient;

export interface UnusedRulePlanRow {
  readonly kind: 'CONVENTION' | 'FACT';
  readonly id: string;
  /** What the rule says, for the "See them" list. Trimmed by the caller. */
  readonly label: string;
  readonly scopeLevel: ContextScopeLevel;
  /** `max(createdAt, lastServedAt, lastReviewedAt)` - the receipt's evidence. */
  readonly lastSignOfLife: Date;
  /** NULL means no serve was ever recorded, which is only readable as "never
   *  served" because the window covers it. */
  readonly lastServedAt: Date | null;
  /** The owner to tell. `null` is the COMMON case, not an error: `ownerId` is unset on
   *  47% of Fact rows, and an unowned rule is exactly the one the weekly
   *  digest dropped on the floor. The notice reads this and falls through to
   *  the scope's people with manage rights, which is the whole reason it exists. */
  readonly ownerId: string | null;
  /** The Space a PROJECT-scoped rule belongs to, carried so the recipient
   *  ladder can ask who administers THAT Space rather than the workspace. */
  readonly spaceId: string | null;
}

export type UnusedExemptionCounts = Readonly<Record<UnusedExemption, number>>;

export interface UnusedRetirementPlan {
  readonly workspaceId: string;
  /** Any window, not just the setting's 60/90/180 - `/review`'s pruning lane
   *  asks this same question at `REVIEW_LANE_WINDOW_DAYS`. Only the SETTING is
   *  constrained, and it is constrained where it is validated. */
  readonly days: number;
  readonly now: Date;
  /** The ledger's window, or nulls when the roll-up has never run here. */
  readonly trackingSince: Date | null;
  readonly coveredThrough: Date | null;
  /** Whether the window can answer "unused for N days" at all. When false,
   *  `eligible` is empty by construction and `availableFrom` is the date to
   *  show instead. */
  readonly measured: boolean;
  readonly availableFrom: Date | null;
  readonly activeRules: number;
  /** Silent-longest first, which is the order the sweep retires in. */
  readonly eligible: readonly UnusedRulePlanRow[];
  readonly exemptByReason: UnusedExemptionCounts;
}

interface PlanOptions {
  readonly now?: Date;

  /**
   * The exempt list to judge against, INSTEAD of the one on the workspace.
   *
   * One caller passes this and there must never be a second: the preview
   * endpoint, whose whole job is to answer "what would happen if I chose this"
   * about a form nobody has saved. The exempt checkboxes are unsaved state in
   * exactly the way `days` is, and a preview that reads the stored list while
   * reading the unsaved window shows a count for a policy that exists nowhere:
   * someone with manage rights who unticks GOTCHA and narrows 180 to 60 would approve a number
   * computed with GOTCHA still protected.
   *
   * It is an override and not a parameter, and the difference is the whole
   * safety argument below: the sweep and `/review` pass no options at all, so
   * they cannot forget an exemption, and this cannot make a rule eligible in
   * the sweep because the sweep never reaches this line.
   */
  readonly exemptKinds?: readonly LearningKind[];

  /**
   * Whether the rows need their one-line `label`, which is the only reason
   * this plan reads `Convention.body` at all.
   *
   * Default true, and the one caller that turns it off is `/review`'s
   * pruning lane, which asks the plan which rows are eligible and renders its
   * own text from the snapshot it already built. It runs on a page load, once
   * per request, and pulling every ACTIVE convention's whole body to truncate
   * it to {@link LABEL_MAX} and then throw it away is a corpus in transit for
   * a field nobody reads.
   *
   * `label` is `''` in that mode, which is a projection and not a value: a
   * caller that passes `false` has said it will not render these rows. Reading
   * `label` after asking for no labels gets an empty string rather than an
   * error, so the flag belongs only where that promise is obvious.
   */
  readonly withLabels?: boolean;
}

/**
 * What the per-run cap is, in the two numbers it is built from.
 *
 * A floor of 50 rather than a pure percentage, because 10% of a 40-rule corpus
 * is 4 and a workspace with a real backlog would take a year to clear it one
 * handful at a time. A ceiling that grows with the corpus rather than a flat
 * number, because 50 out of 3,000 is a rounding error and 50 out of 120 is a
 * bad Sunday.
 */
const SWEEP_CAP_FLOOR = 50;
const SWEEP_CAP_FRACTION = 0.1;

export function sweepCap(activeRules: number): number {
  return Math.max(SWEEP_CAP_FLOOR, Math.ceil(activeRules * SWEEP_CAP_FRACTION));
}

/**
 * The spike hold.
 *
 * The failure this exists for does not look like a bug from in here. A
 * retrieval regression (a ranker change, a scope filter, a broken embedding
 * backfill) stops rules being served. Nothing errors. The clocks simply stop
 * advancing, and `days` later the eligible pool swells with rules that were
 * being used right up until the regression. The sweep cannot tell that from a
 * workspace that genuinely stopped needing 200 rules, so it declines to and says so.
 *
 * Both conditions must hold. The ratio alone would trip on 2 to 7 in a small
 * workspace, which is noise; the absolute delta alone would trip on any large
 * workspace's ordinary week.
 */
const SPIKE_HOLD_RATIO = 3;
const SPIKE_HOLD_MIN_DELTA = 25;

export function isEligibilitySpike(
  eligible: number,
  previousEligible: number | null
): boolean {
  if (previousEligible === null) return false;
  return (
    eligible > previousEligible * SPIKE_HOLD_RATIO &&
    eligible - previousEligible > SPIKE_HOLD_MIN_DELTA
  );
}

/**
 * Why a sweep retired nothing, or that it did.
 *
 * Four values rather than a `retired: number` and a shrug. "Nothing was
 * retired" is four different facts about a workspace, and three of them are
 * things someone with manage rights would want to know: the record cannot answer yet, the corpus
 * is clean, or we declined on purpose.
 */
export type SweepOutcome =
  | 'retired'
  /**
   * A rehearsal that WOULD have retired. Its own outcome rather than
   * `retired`, because `outcome: 'retired', retired: 0` is a sentence that
   * needs a second field to make sense of, and a run log is read by scanning
   * the first one. `attempted` is still the number of rows it would have taken.
   */
  | 'dry-run'
  | 'not-measured'
  | 'nothing-eligible'
  | 'spike-hold';

interface SweepOptions {
  readonly now?: Date;
  /**
   * Rehearse everything, write nothing. Including the baseline the
   * spike hold reads next week: a rehearsal that moved it would change a real
   * decision, which is the one way a dry run can do damage.
   */
  readonly dryRun?: boolean;
}

export interface UnusedSweepResult {
  readonly workspaceId: string;
  readonly days: UnusedRetireDays;
  readonly outcome: SweepOutcome;
  readonly dryRun: boolean;
  /** What the predicate found, before the cap. The spike hold's number. */
  readonly eligible: number;
  readonly cap: number;
  /** `min(eligible, cap)`: how many rows the sweep actually tried to archive. */
  readonly attempted: number;
  readonly retired: number;
  /**
   * The conditional archive said no: between the plan and the write, somebody
   * restored the rule, marked it still true, pinned it, or an agent received
   * it. Not an error. The most interesting number on this object.
   */
  readonly held: number;
  /** The archive threw. Isolated per row, never fatal to the run. */
  readonly failed: number;
  /**
   * WHAT it took, not just how many.
   *
   * The counts above are for the run log; these rows are for the people whose
   * rules they were. Empty on every outcome except `retired`, and empty on a
   * dry run by construction, because a rehearsal archives nothing and there is
   * nothing to announce.
   */
  readonly retiredRows: readonly UnusedRulePlanRow[];
  /**
   * Who set the policy, resolved once here rather than again in the notifier.
   * `null` when nobody is named or that account is gone. It travels at all
   * because the act is only permitted since a person chose it,
   * so the message about the act has to be able to say who.
   */
  readonly setByName: string | null;
  readonly previousEligible: number | null;
  readonly activeRules: number;
  readonly exemptByReason: UnusedExemptionCounts;
}

const EMPTY_EXEMPTIONS: UnusedExemptionCounts = {
  /**
   * Structurally always 0 here, and the key stays anyway. The plan's two
   * queries filter on `status: ACTIVE`, so no non-active rule is ever handed to
   * `classifyRule` by this service and criterion 1 cannot fire. The criterion is
   * not redundant: `classifyRule` is a pure predicate with its own truth table,
   * and a caller that does not pre-filter (a future preview over a wider set,
   * the proof script) needs it. The zero is a true statement about this caller,
   * not a counter nobody wired up.
   */
  'not-active': 0,
  'always-on': 0,
  'kind-exempt': 0,
  'file-distributed': 0,
  'guardrail-cited': 0,
  provisional: 0,
  'future-expiry': 0,
  'not-measured': 0,
  'younger-than-window': 0,
  'scope-idle': 0,
  'recently-used': 0,
};

/** One line of a rule, for a list someone with manage rights skims. */
const LABEL_MAX = 160;

function labelOf(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > LABEL_MAX
    ? `${oneLine.slice(0, LABEL_MAX - 1)}…`
    : oneLine;
}

export class UnusedRuleRetirementService extends BaseService {
  /**
   * What would happen if this workspace retired rules unused for `days`.
   *
   * `now` is a parameter because the sweep stamps one instant per run and every
   * row in a run has to be judged against the same clock - two rules on either
   * side of a cutoff that moved mid-run is exactly the kind of difference
   * nobody would ever find.
   */
  async planForWorkspace(
    workspaceId: string,
    days: number,
    options: PlanOptions = {},
    client: UnusedRuleClient = this.prisma
  ): Promise<UnusedRetirementPlan> {
    const now = options.now ?? new Date();
    const withLabels = options.withLabels ?? true;

    const [
      tracking,
      settings,
      conventions,
      memories,
      guardrails,
      spaces,
      bindings,
    ] = await Promise.all([
      client.serveTracking.findUnique({ where: { workspaceId } }),
      /*
       * Item 6: the kinds this workspace exempts.
       *
       * Read HERE rather than passed in, so the weekly sweep and
       * `/review`'s pruning lane see the same list without either being asked
       * for it. An exemption a caller has to remember to supply is one a
       * caller forgets, and forgetting it archives the rules someone with manage rights
       * explicitly protected. `PlanOptions.exemptKinds` can override what this
       * returns, and the note there is why that is the preview's alone.
       */
      client.workspaceAgentSettings.findUnique({
        where: { workspaceId },
        select: { unusedRuleRetireExemptKinds: true },
      }),
      client.convention.findMany({
        where: { workspaceId, status: ConventionStatus.ACTIVE },
        select: {
          id: true,
          body: withLabels,
          status: true,
          alwaysInject: true,
          autoProvisional: true,
          expiresAt: true,
          createdAt: true,
          lastServedAt: true,
          lastReviewedAt: true,
          scopeLevel: true,
          spaceId: true,
          spaceIds: true,
          ownerId: true,
          kind: true,
        },
      }),
      client.fact.findMany({
        where: { workspaceId, status: ConventionStatus.ACTIVE },
        select: {
          id: true,
          name: true,
          status: true,
          autoProvisional: true,
          expiresAt: true,
          createdAt: true,
          lastServedAt: true,
          lastReviewedAt: true,
          scopeLevel: true,
          spaceId: true,
          ownerId: true,
        },
      }),
      // A guardrail's `conventionId` survives the rule being edited or rescoped,
      // and `onDelete: SetNull` means a dangling one cannot exempt anything.
      client.guardrail.findMany({
        where: { workspaceId, conventionId: { not: null } },
        select: { conventionId: true },
      }),
      client.space.findMany({
        where: { workspaceId },
        select: { id: true, lastRecallAt: true },
      }),
      // The file-distribution channel. `getContextBundle` hands a bound
      // repo every WORKSPACE-scoped Fact plus the binding's OWN
      // space's, and the CLI writes each one to
      // `~/.claude/projects/<repo>/memory/`. `syncEnabled: false` is a
      // person switching that channel off, so it stops distributing and the
      // rows become ordinary sweep candidates again.
      client.repoBinding.findMany({
        where: { workspaceId, syncEnabled: true },
        select: { spaceId: true },
      }),
    ]);

    const window: ServeWindow | null = tracking
      ? {
          trackingSince: tracking.trackingSince,
          coveredThrough: tracking.coveredThrough,
        }
      : null;

    const citedConventionIds = new Set(
      guardrails.map((g) => g.conventionId).filter((id): id is string => !!id)
    );
    const spaceLastRecallAt = new Map(
      spaces.map((p) => [p.id, p.lastRecallAt])
    );

    /**
     * Is `harbor sync` pushing memories into repos at all, and into which
     * Spaces?
     *
     * One binding anywhere in the workspace is enough for the WORKSPACE-scoped
     * half, because the bundle's scope filter takes every workspace memory for
     * every binding. A PROJECT-scoped memory travels only to the bindings whose
     * own `spaceId` matches, which is why the Space ids are kept rather than
     * a bare boolean.
     */
    const syncingAtAll = bindings.length > 0;
    const boundSpaceIds = new Set(
      bindings.map((b) => b.spaceId).filter((id): id is string => !!id)
    );
    /**
     * Keyed on `scopeLevel`, not on `spaceId === null`, because that is
     * what the bundle's own filter keys on. The two come apart on rows where
     * `scopeLevel` is WORKSPACE and a stale `spaceId` survives, and the
     * difference runs in the dangerous direction: the bundle would ship such a
     * row while a `spaceId`-based test here called it undistributed and let
     * the sweep take it.
     */
    const memoryIsFileDistributed = (
      scopeLevel: ContextScopeLevel,
      spaceId: string | null
    ): boolean => {
      if (!syncingAtAll) return false;
      if (scopeLevel === 'WORKSPACE') return true;
      return spaceId !== null && boundSpaceIds.has(spaceId);
    };

    /**
     * `ownerId` and `spaceId` ride ALONGSIDE the candidate rather than
     * inside it. `UnusedRuleCandidate` is the pure predicate's input and its
     * header promises a truth table over it; who owns a rule has no bearing on
     * whether it is unused (an owner is a person to TELL, not
     * a reason to keep), so putting it there would be a field the predicate
     * must be shown to ignore. The owner notice needs it, so it travels next
     * to the candidate, not in it.
     */
    const candidates: {
      candidate: UnusedRuleCandidate;
      label: string;
      ownerId: string | null;
      spaceId: string | null;
    }[] = [
      ...conventions.map((c) => ({
        // `?? ''` is reachable only under `withLabels: false`, where the
        // column was never selected. See the option's note: that caller has
        // already said it will not render these rows.
        label: labelOf(c.body ?? ''),
        ownerId: c.ownerId,
        spaceId: c.spaceId,
        candidate: {
          kind: 'CONVENTION' as const,
          // The CAPTURE kind, not the table. A Convention row can be a
          // CONVENTION, a PATTERN or a GOTCHA, and the exempt list is written
          // in those words because that is what someone with manage rights reads on /knowledge.
          learningKind: c.kind,
          id: c.id,
          status: c.status,
          alwaysInject: c.alwaysInject,
          autoProvisional: c.autoProvisional,
          expiresAt: c.expiresAt,
          createdAt: c.createdAt,
          lastServedAt: c.lastServedAt,
          lastReviewedAt: c.lastReviewedAt,
          scopeLevel: c.scopeLevel,
          // `spaceId` is the legacy single target and mirrors `spaceIds[0]`,
          // but the two have drifted on old rows, so the union is what the
          // manifest's scope tags actually resolve to.
          spaceIds: unique([...(c.spaceId ? [c.spaceId] : []), ...c.spaceIds]),
          citedByGuardrail: citedConventionIds.has(c.id),
          // The sync bundle carries skills, memories and documents. A
          // convention is not in it, so this channel cannot reach one.
          fileDistributed: false,
        },
      })),
      ...memories.map((m) => ({
        label: labelOf(m.name),
        ownerId: m.ownerId,
        spaceId: m.spaceId,
        candidate: {
          kind: 'FACT' as const,
          // Fact has no `kind` column, so it IS `FACT`. The
          // exemption is therefore all-or-nothing for memories; there is no
          // finer cut in the schema to offer.
          learningKind: LearningKind.FACT,
          id: m.id,
          status: m.status,
          // Fact has no `alwaysInject`. Passing `false` is not a
          // shortcut: a memory cannot be pinned always-on, so the question is
          // genuinely answered no.
          alwaysInject: false,
          autoProvisional: m.autoProvisional,
          expiresAt: m.expiresAt,
          createdAt: m.createdAt,
          lastServedAt: m.lastServedAt,
          lastReviewedAt: m.lastReviewedAt,
          scopeLevel: m.scopeLevel,
          spaceIds: m.spaceId ? [m.spaceId] : [],
          // No guardrail can cite a memory - `Guardrail.conventionId` is the
          // only link and it points at the conventions table.
          citedByGuardrail: false,
          fileDistributed: memoryIsFileDistributed(m.scopeLevel, m.spaceId),
        },
      })),
    ];

    const exemptKinds: ReadonlySet<LearningKind> = new Set(
      options.exemptKinds ?? settings?.unusedRuleRetireExemptKinds ?? []
    );

    const eligible: UnusedRulePlanRow[] = [];
    const exemptByReason: Record<UnusedExemption, number> = {
      ...EMPTY_EXEMPTIONS,
    };

    for (const { candidate, label, ownerId, spaceId } of candidates) {
      const verdict = classifyRule(candidate, {
        now,
        days,
        window,
        exemptKinds,
        spaceLastRecallAt,
      });
      if (!verdict.eligible) {
        exemptByReason[verdict.reason] += 1;
        continue;
      }
      eligible.push({
        kind: candidate.kind,
        id: candidate.id,
        label,
        scopeLevel: candidate.scopeLevel,
        lastSignOfLife: verdict.lastSignOfLife,
        lastServedAt: candidate.lastServedAt,
        ownerId,
        spaceId,
      });
    }

    eligible.sort(
      (a, b) => a.lastSignOfLife.getTime() - b.lastSignOfLife.getTime()
    );

    return {
      workspaceId,
      days,
      now,
      trackingSince: tracking?.trackingSince ?? null,
      coveredThrough: tracking?.coveredThrough ?? null,
      measured: windowCanAnswer(window, days, now),
      availableFrom: coverageAvailableFrom(window, days),
      activeRules: candidates.length,
      eligible,
      exemptByReason,
    };
  }

  /**
   * The weekly sweep, for ONE workspace that opted in.
   *
   * It calls `planForWorkspace` and archives what comes back, and that is
   * the entire relationship between the dialog and the act. There is no
   * second query that "estimates": the number someone with manage rights was shown when they
   * turned this on and the rows that leave recall on Sunday are the same answer
   * to the same question, computed by the same code.
   *
   * The four things this adds on top of the plan, in the order they apply:
   *
   *  1. The window must be able to answer (criterion 7, already enforced
   *     inside the predicate: an unmeasured window yields an empty `eligible`).
   *     Reported as its own outcome so a workspace that turned the setting on
   *     too early is distinguishable from one whose corpus is clean.
   *  2. The spike hold, which declines the whole run.
   *  3. The per-run cap, silent-longest first, which is the order
   *     `planForWorkspace` already sorts in.
   *  4. The conditional archive and the receipt, per row.
   *
   * Every archive is isolated. One row that throws must not strand the rest,
   * for the same reason provisional decay guards its revoke loop: the sweep runs
   * weekly, and a run that aborts halfway leaves a workspace half-swept with no
   * record of where it stopped.
   */
  async sweepWorkspace(
    workspaceId: string,
    days: UnusedRetireDays,
    options: SweepOptions = {}
  ): Promise<UnusedSweepResult> {
    const now = options.now ?? new Date();
    const dryRun = options.dryRun ?? false;

    const plan = await this.planForWorkspace(workspaceId, days, { now });
    const cap = sweepCap(plan.activeRules);

    const tracking = await this.prisma.serveTracking.findUnique({
      where: { workspaceId },
      select: { lastSweepEligible: true, trackingSince: true },
    });
    const previousEligible = tracking?.lastSweepEligible ?? null;

    const base = {
      workspaceId,
      days,
      dryRun,
      eligible: plan.eligible.length,
      cap,
      previousEligible,
      activeRules: plan.activeRules,
      exemptByReason: plan.exemptByReason,
      // Empty here and overridden only on the terminal return. Every early
      // exit below is a run that archived nothing, and defaulting them this
      // way means a new early exit cannot accidentally hand the notifier rows
      // it never took.
      retiredRows: [] as UnusedRulePlanRow[],
      setByName: null as string | null,
    };

    for (const [reason, count] of Object.entries(plan.exemptByReason)) {
      if (count > 0) {
        counter('kg.unused_retire.exempt', { workspaceId, reason }, count);
      }
    }

    // 1 ── the record cannot answer. Nothing is eligible by construction, and
    //      NO baseline is written: a run that measured nothing has no
    //      measurement to hand next week, and recording a 0 here would make the
    //      first real week look like a spike from zero.
    if (!plan.measured) {
      return {
        ...base,
        outcome: 'not-measured',
        attempted: 0,
        retired: 0,
        held: 0,
        failed: 0,
      };
    }

    // 2 ── the spike hold. The baseline IS written, so this is a one-week
    //      cooling-off rather than a permanent stop (see `ServeTracking`).
    if (isEligibilitySpike(plan.eligible.length, previousEligible)) {
      counter('kg.unused_retire.spike_hold', {
        workspaceId,
        eligible: String(plan.eligible.length),
        previous: String(previousEligible),
      });
      logger.warn('[unused-retire] eligible count spiked; retiring nothing', {
        workspaceId,
        days,
        eligible: plan.eligible.length,
        previousEligible,
      });
      await this.recordSweepBaseline(
        workspaceId,
        plan.eligible.length,
        now,
        dryRun
      );
      return {
        ...base,
        outcome: 'spike-hold',
        attempted: 0,
        retired: 0,
        held: 0,
        failed: 0,
      };
    }

    if (plan.eligible.length === 0) {
      await this.recordSweepBaseline(workspaceId, 0, now, dryRun);
      return {
        ...base,
        outcome: 'nothing-eligible',
        attempted: 0,
        retired: 0,
        held: 0,
        failed: 0,
      };
    }

    // 3 ── the cap, over a list the plan already sorted silent-longest first.
    const batch = plan.eligible.slice(0, cap);
    const cutoff = new Date(now.getTime() - days * DAY_MS);
    const policy = await this.loadRetirePolicyAuthor(workspaceId);
    /*
     * The conditional archive, for the exempt list: re-read here, at the top of the write phase,
     * never taken from `plan`.
     *
     * The plan is a snapshot and this is the one exemption someone with manage rights reaches
     * for in the minutes the run is happening: the preview alarms them, they
     * tick GOTCHA, and without this re-read the batch already in flight would
     * archive gotchas anyway. Every other keep-signal is a column on the row
     * and is re-checked per row by the WHERE; this one lives on
     * `WorkspaceAgentSettings`, so the freshest it can be without a query per
     * row is once per run, which is a window of seconds instead of the hours
     * between planning and finishing.
     */
    const exemptKinds = await this.loadExemptKinds(workspaceId);

    const retiredRows: UnusedRulePlanRow[] = [];
    let retired = 0;
    let held = 0;
    let failed = 0;

    // The rehearsal is decided once, in front of the loop, not per row: a dry
    // run walks nothing, and the guard sits where no edit inside the loop can
    // land a write above it.
    for (const row of dryRun ? [] : batch) {
      try {
        const archived = await this.archiveOne(
          row,
          workspaceId,
          cutoff,
          now,
          exemptKinds
        );
        if (!archived) {
          held += 1;
          continue;
        }
        retired += 1;
        // Pushed after `archiveOne` returned true, never before. `held` and
        // `failed` rows must not reach the notifier: one was rescued by a
        // person between the plan and the write, the other never left
        // recall at all, and a notice about either is a receipt for an act
        // that did not happen.
        retiredRows.push(row);
        await this.writeReceipt({
          workspaceId,
          row,
          days,
          policy,
          trackingSince: plan.trackingSince,
          now,
        });
      } catch (error) {
        failed += 1;
        logger.warn('[unused-retire] archive threw; other rows continue', {
          workspaceId,
          kind: row.kind,
          id: row.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (retired > 0)
      counter(
        'kg.unused_retire.retired',
        { workspaceId, days: String(days) },
        retired
      );
    if (held > 0) counter('kg.unused_retire.held', { workspaceId }, held);
    if (failed > 0) counter('kg.unused_retire.failed', { workspaceId }, failed);

    await this.recordSweepBaseline(
      workspaceId,
      plan.eligible.length,
      now,
      dryRun
    );

    return {
      ...base,
      outcome: dryRun ? 'dry-run' : 'retired',
      attempted: batch.length,
      retired,
      held,
      failed,
      retiredRows,
      setByName: policy.name,
    };
  }

  /** One archive path, chosen by kind, conditional on the row. */
  private async archiveOne(
    row: UnusedRulePlanRow,
    workspaceId: string,
    cutoff: Date,
    now: Date,
    exemptKinds: readonly LearningKind[]
  ): Promise<boolean> {
    if (row.kind === 'CONVENTION') {
      // The kind goes INTO the WHERE rather than being tested here, so the
      // exemption and the row's own state are one conditional claim. A test
      // in this function would be a read followed by a write with a gap in
      // between, which is the shape the conditional archive exists to remove.
      const archived = await serviceRegistry
        .getConventionService()
        .archiveIfStillUnused(row.id, workspaceId, cutoff, now, exemptKinds);
      return archived !== null;
    }
    // Tested here, because `Fact` has no `kind` column to put in a
    // WHERE: every memory IS `FACT`, so exempting that kind exempts the
    // whole arm. Returning `false` reports the row as HELD, which is the
    // truthful outcome and the one that keeps it out of `retiredRows` and
    // therefore out of the notice.
    if (exemptKinds.includes(LearningKind.FACT)) return false;
    const archived = await serviceRegistry
      .getFactService()
      .archiveIfStillUnused(row.id, workspaceId, cutoff, now);
    return archived !== null;
  }

  /**
   * The workspace's exempt kinds, read fresh.
   *
   * Separate from {@link loadRetirePolicyAuthor} rather than folded into its
   * select, because the two are read at different moments on purpose: the
   * receipt's author is copied at decision time and must not move under an act
   * that already happened, while this one is a re-check and is worth as little
   * staleness as possible.
   */
  private async loadExemptKinds(
    workspaceId: string
  ): Promise<readonly LearningKind[]> {
    const settings = await this.prisma.workspaceAgentSettings.findUnique({
      where: { workspaceId },
      select: { unusedRuleRetireExemptKinds: true },
    });
    return settings?.unusedRuleRetireExemptKinds ?? [];
  }

  /**
   * The receipt, and it names its own evidence.
   *
   * Every clause is copied at decision time, never referenced. The
   * settings row can be changed tomorrow and `serve_tracking` moves every night;
   * a receipt that re-read either would change its story under an act that
   * already happened. That is the same contract the subject-death receipt
   * keeps, for the same reason: this sentence is the whole difference between
   * "the product maintains your graph" and "the product deleted my rule".
   *
   * `citationCount` stays NULL. Nothing here measured citations, and a `0`
   * would be a lie wearing a number.
   *
   * Best-effort, after the archive. A receipt that fails must not un-archive a
   * row or abort the run; the ledger's own `RETIRED` event still carries the
   * cause, and this is loud in the log.
   */
  private async writeReceipt(args: {
    workspaceId: string;
    row: UnusedRulePlanRow;
    days: UnusedRetireDays;
    policy: RetirePolicyAuthor;
    trackingSince: Date | null;
    now: Date;
  }): Promise<void> {
    const { workspaceId, row, days, policy, trackingSince, now } = args;
    const atomId =
      row.kind === 'CONVENTION'
        ? conventionAtomKey(row.id)
        : factAtomKey(row.id);
    const conventionId = row.kind === 'CONVENTION' ? row.id : null;
    const factId = row.kind === 'FACT' ? row.id : null;

    const data = {
      conventionId,
      factId,
      outcome: 'retired',
      cause: 'unused',
      undecidableReason: null,
      evidence: unusedEvidenceSentence({
        days,
        lastServedAt: row.lastServedAt,
        trackingSince,
        policy,
      }),
      signalKind: UNUSED_SIGNAL_KIND,
      // No sha, no session, no connector item. The signal IS the window, and
      // the window is already in the sentence.
      signalRef: null,
      reposInScope: 0,
      citationCount: null,
      decidedAt: now,
    };

    try {
      await this.prisma.atomRetirement.upsert({
        where: {
          workspaceId_atomId_signalKind: {
            workspaceId,
            atomId,
            signalKind: UNUSED_SIGNAL_KIND,
          },
        },
        create: { workspaceId, atomId, ...data },
        update: data,
      });
      await appendRetirementEvent({
        db: this.prisma,
        workspaceId,
        atomId,
        conventionId,
        factId,
        outcome: data.outcome,
        cause: data.cause,
        evidence: data.evidence,
        signalKind: UNUSED_SIGNAL_KIND,
        signalRef: null,
      });
    } catch (error) {
      counter('kg.unused_retire.receipt_failed', { workspaceId });
      logger.warn(
        '[unused-retire] receipt write failed (row already archived)',
        {
          workspaceId,
          atomId,
          error: error instanceof Error ? error.message : String(error),
        }
      );
    }
  }

  /** The policy and the person who set it, for the receipt's second sentence. */
  private async loadRetirePolicyAuthor(
    workspaceId: string
  ): Promise<RetirePolicyAuthor> {
    const settings = await this.prisma.workspaceAgentSettings.findUnique({
      where: { workspaceId },
      select: { unusedRuleRetireSetById: true, unusedRuleRetireSetAt: true },
    });
    if (!settings?.unusedRuleRetireSetById) {
      return { name: null, setAt: settings?.unusedRuleRetireSetAt ?? null };
    }
    // No FK on the column, deliberately: a deleted user must not cascade a
    // workspace's governance setting away. So the lookup can legitimately miss,
    // and the receipt drops the attribution clause rather than inventing one.
    const user = await this.prisma.user.findUnique({
      where: { id: settings.unusedRuleRetireSetById },
      select: { name: true, email: true },
    });
    return {
      name: user?.name ?? user?.email ?? null,
      setAt: settings.unusedRuleRetireSetAt,
    };
  }

  /**
   * The spike hold's baseline. Written on every run that could MEASURE, including a held
   * one; never on a dry run.
   *
   * `updateMany` rather than `update`: a workspace whose setting is on but whose
   * roll-up has never run has no `serve_tracking` row at all, and that case is
   * already handled above as `not-measured`. Creating one here would mint a
   * coverage claim out of a sweep, which is the one thing this table must never
   * contain.
   */
  private async recordSweepBaseline(
    workspaceId: string,
    eligible: number,
    now: Date,
    dryRun: boolean
  ): Promise<void> {
    if (dryRun) return;
    await this.prisma.serveTracking.updateMany({
      where: { workspaceId },
      data: { lastSweepAt: now, lastSweepEligible: eligible },
    });
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The receipt's `signalKind`. Its own value, so the projection's unique key
 *  `(workspace, atom, signalKind)` keeps an unused retirement beside, not on top
 *  of, a subject-death receipt for the same atom. */
const UNUSED_SIGNAL_KIND = 'usage_window';

interface RetirePolicyAuthor {
  readonly name: string | null;
  readonly setAt: Date | null;
}

const asDay = (date: Date): string => date.toISOString().slice(0, 10);

/**
 * The sentence a person reads on the archived row.
 *
 * **The never-served branch is not a variant, it is the common case, and it
 * must never print "never sent" unqualified.** A rule with no serve at all is
 * only readable as unused BECAUSE the window vouches for the period, and the
 * sentence has to carry that bound or it is the same lie as an empty list
 * rendered as a confident "never".
 */
export function unusedEvidenceSentence(args: {
  days: UnusedRetireDays;
  lastServedAt: Date | null;
  trackingSince: Date | null;
  policy: RetirePolicyAuthor;
}): string {
  const { days, lastServedAt, trackingSince, policy } = args;

  const fact = lastServedAt
    ? `No agent received this rule in ${days} days (last sent ${asDay(lastServedAt)}).`
    : trackingSince
      ? `No agent has ever received this rule since the serve record began on ${asDay(trackingSince)}, which is more than ${days} days.`
      : `No agent received this rule in ${days} days.`;

  const attribution =
    policy.name && policy.setAt
      ? ` Retired by the workspace setting "After ${days} days", set by ${policy.name} on ${asDay(policy.setAt)}.`
      : ` Retired by the workspace setting "After ${days} days".`;

  return `${fact}${attribution}`;
}

function unique(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

export const unusedRuleRetirementService = new UnusedRuleRetirementService();
