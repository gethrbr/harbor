/**
 * May this rule be retired for not being used?
 *
 * "Unused" has one predicate and one home: this file. See
 * `prisma/schema.prisma` `ServeTracking` for the window contract.
 *
 * A retirement is automatic only when it is decidable from evidence outside
 * the corpus, and proposed when it rests on statistics about the corpus,
 * because a ranking bug can make a good rule look dead. Someone with manage rights may opt into
 * the statistical kind once, for their workspace, with their name on it. This
 * file is the whole of what that opt-in buys: every rule a sweep may touch has
 * to come through here first.
 *
 * It is pure, and there is exactly one of it. The person approves a number
 * ("38 rules would be retired on Sunday") and the job then archives rows. If
 * the preview and the sweep each carried their own notion of "unused", the
 * number someone with manage rights consented to and the rules that left their brain could
 * differ. So the preview, the sweep and the review pruning lane all call
 * `classifyRule`, and nothing else decides.
 *
 * Pure in, pure out: no Prisma, no clock, no env. `now` is passed because a
 * predicate that reads the wall clock cannot be given a truth table.
 *
 * `lastServedAt = NULL` does not mean "never used". It means "no serve
 * recorded since tracking began", and only `ServeTracking` can tell those
 * apart. So criterion 7 is about the workspace, not the rule: unless the
 * ledger can vouch for the whole N-day window and is still fresh, every rule
 * in the workspace is `not-measured` and nothing is eligible. A stalled
 * roll-up looks exactly like a corpus nobody uses, and this keeps them apart.
 */

/** The accepted windows for the setting that archives things. 60 is a
 *  floor, not a starting point: a release procedure is correctly silent most
 *  weeks.
 *
 *  This union constrains the policy, not the predicate. See
 *  `UnusedPolicyContext.days`. */
export const UNUSED_RETIRE_DAY_OPTIONS = [60, 90, 180] as const;

export type UnusedRetireDays = (typeof UNUSED_RETIRE_DAY_OPTIONS)[number];

export function isUnusedRetireDays(value: unknown): value is UnusedRetireDays {
  return (
    typeof value === 'number' &&
    (UNUSED_RETIRE_DAY_OPTIONS as readonly number[]).includes(value)
  );
}

/**
 * The window `/review`'s pruning lane and the weekly digest ask about.
 *
 * Deliberately below the 60-day floor, and that is not a contradiction.
 * The floor exists because archiving on a short window is wrong: a release
 * procedure is correctly silent for weeks and a sweep that took it would be
 * destroying something useful. Suggesting a rule for a person to look at costs
 * nothing and is the whole job of a review lane, so it wants the shorter
 * window. The two numbers differ because the two acts differ.
 */
export const REVIEW_LANE_WINDOW_DAYS = 30;

/**
 * How stale the ledger may be before it stops being evidence. The schema's
 * `ServeTracking` comment is the contract: `coveredThrough >= now - 2d`.
 *
 * Same magnitude as, but not the same number as, `OVERLAP_DAYS` in
 * `serve-ledger.service.ts`. That one is how far back a run re-reads to absorb
 * a missed night; this is how old a claim may be before a reader refuses it.
 * The writer's tolerance and the reader's are allowed to diverge, so they do
 * not share a constant.
 */
export const COVERAGE_FRESHNESS_DAYS = 2;

/*
 * A type-only import, and the only import in this file. The candidate shape
 * below is deliberately not a Prisma type, because `Fact` lacks columns
 * `Convention` has and the predicate wants one shape. An enum is the opposite
 * case: hand-mirroring `LearningKind` here would be a second list that can
 * silently disagree with the column it is compared against. `import type`
 * erases at compile time, so this costs no runtime dependency.
 */
import type { LearningKind } from '@prisma/client';

const DAY_MS = 24 * 60 * 60 * 1000;

export type UnusedExemption =
  /** Not an active rule: a draft or something already archived. */
  | 'not-active'
  /** `alwaysInject` - injected on every in-scope session by an explicit choice. */
  | 'always-on'
  /** Its `LearningKind` is on the workspace's exempt list. Someone with manage rights decided
   *  this whole class is not judged on silence. */
  | 'kind-exempt'
  /** Written into a bound repo's agent memory directory by `harbor sync`, so it
   *  is read without any recall and the serve ledger cannot see it. */
  | 'file-distributed'
  /** A Guardrail cites it. Silence can mean everyone obeys it. */
  | 'guardrail-cited'
  /** `autoProvisional`: added on its own and not yet reviewed; Review proposes it. */
  | 'provisional'
  /** The author already set a lifetime; the expiry sweep owns it. */
  | 'future-expiry'
  /**
   * The ledger cannot vouch for the window, which is a fact about the
   * workspace and says nothing about any rule.
   *
   * Separate from `younger-than-window`, although both mean "no answer yet",
   * because only one of them needs a person. A corpus whose rules are simply
   * new resolves itself by waiting; a roll-up that has stalled needs a fix.
   * Under a shared label the actionable one would be invisible inside the
   * patient one.
   */
  | 'not-measured'
  /** The rule is younger than the window, so it has not yet had N days in
   *  which to be served. Resolves itself on the rule's Nth day. */
  | 'younger-than-window'
  /** Space-scoped, and nobody worked in its Space during the window. */
  | 'scope-idle'
  /** Served, reviewed or created inside the window. */
  | 'recently-used';

type UnusedVerdict =
  | { readonly eligible: true; readonly lastSignOfLife: Date }
  | { readonly eligible: false; readonly reason: UnusedExemption };

/**
 * A rule, flattened to the things the predicate asks about.
 *
 * Deliberately not a Prisma type: `Fact` has no `alwaysInject` column,
 * so the caller passes `false` for it and the predicate keeps one shape.
 */
export interface UnusedRuleCandidate {
  readonly kind: 'CONVENTION' | 'FACT';
  /**
   * The rule's `LearningKind`, which is not {@link kind}.
   *
   * `kind` above is the table the row lives in; this is what the capture
   * was. A Convention row can be a CONVENTION, a PATTERN or a GOTCHA, and the
   * exempt list is written in those words because that is what someone with manage rights sees
   * on `/knowledge`.
   *
   * A Fact has no such column, so its caller passes `FACT`.
   * The asymmetry is the schema's, not this predicate's: exempting
   * FACT exempts every `Fact` row, and there is no finer cut to make.
   */
  readonly learningKind: LearningKind;
  readonly id: string;
  readonly status: string;
  readonly alwaysInject: boolean;
  readonly autoProvisional: boolean;
  readonly expiresAt: Date | null;
  readonly createdAt: Date;
  /** The serve clock. NULL is "nothing recorded", not "never served". */
  readonly lastServedAt: Date | null;
  /** The keep marker. "Still true" on /review writes it; so does Restore. */
  readonly lastReviewedAt: Date | null;
  readonly scopeLevel: 'WORKSPACE' | 'PROJECT';
  /** Every Space this rule is filed under. Empty for a WORKSPACE rule. */
  readonly spaceIds: readonly string[];
  readonly citedByGuardrail: boolean;
  /**
   * `harbor sync` writes this rule into a bound repo's agent memory directory,
   * so an agent reads it off disk rather than asking for it.
   *
   * Always `false` for a CONVENTION. The sync bundle carries skills,
   * memories and documents; conventions are not in it
   * (`repo-binding.controller.ts` `getContextBundle`).
   */
  readonly fileDistributed: boolean;
}

/** `ServeTracking`, as the reader sees it. */
export interface ServeWindow {
  readonly trackingSince: Date;
  readonly coveredThrough: Date;
}

export interface UnusedPolicyContext {
  readonly now: Date;
  /**
   * A plain number, not `UnusedRetireDays`. The predicate answers "no
   * sign of life in N days" for any N; the setting is what may only be 60, 90
   * or 180, and that constraint lives where the setting is validated
   * (`workspace-agent-settings.validation.ts`,
   * `workspace-agent-governance.service.ts`) rather than here. Typing it as
   * the union would mean either widening the union, which hands someone with manage rights a
   * 30-day archive option that the floor exists to refuse, or giving the
   * review lane a second predicate. One definition, two callers, two windows.
   */
  readonly days: number;
  /**
   * Kinds this workspace exempts, from `unusedRuleRetireExemptKinds`.
   *
   * A set rather than an array, and required rather than optional: an
   * optional exemption list is one a caller forgets, and forgetting it here
   * archives the rules someone with manage rights explicitly protected. Empty is the ordinary
   * case and has to be passed on purpose.
   */
  readonly exemptKinds: ReadonlySet<LearningKind>;
  /** `null` = the roll-up has never run for this workspace. */
  readonly window: ServeWindow | null;
  /** `Space.lastRecallAt` per Space id. A missing key is a Space that has
   *  never resolved a recall, which is the same answer as `null`. */
  readonly spaceLastRecallAt: ReadonlyMap<string, Date | null>;
}

/**
 * Is the ledger allowed to answer "unused for N days" at all?
 *
 * Both halves matter and they fail differently: the length test stops a young
 * record from being read as silence, and the freshness test stops a dead
 * roll-up from being read as silence. Without the second, a job that died a
 * month ago produces a workspace where every rule looks abandoned.
 */
export function windowCanAnswer(
  window: ServeWindow | null,
  days: number,
  now: Date
): boolean {
  if (!window) return false;
  const covered =
    window.coveredThrough.getTime() - window.trackingSince.getTime();
  if (covered < days * DAY_MS) return false;
  return (
    window.coveredThrough.getTime() >=
    now.getTime() - COVERAGE_FRESHNESS_DAYS * DAY_MS
  );
}

/**
 * The date an N-day window first becomes answerable, for the "not enough
 * history" copy. `null` when nothing has been recorded yet, because
 * "available from" is unknowable before the clock starts.
 *
 * It is `trackingSince + N`, not `now + N`: coverage already accrued counts.
 * A workspace tracked since Sep 16 can answer 90 days from Dec 15, whatever
 * day the person opens the setting.
 */
export function coverageAvailableFrom(
  window: ServeWindow | null,
  days: number
): Date | null {
  if (!window) return null;
  return new Date(window.trackingSince.getTime() + days * DAY_MS);
}

/**
 * The verdict. Order matters: the first failing criterion is the
 * reason someone with manage rights is shown, so the cheap structural exemptions are asked
 * before the statistical ones. A rule that is both always-on and never served
 * reads as `always-on`, which is the honest reason it will never be retired.
 */
export function classifyRule(
  rule: UnusedRuleCandidate,
  ctx: UnusedPolicyContext
): UnusedVerdict {
  // 1. Kind. Sources and document chunks retire with their source; skills are
  //    files. Only an active rule is in anyone's recall to begin with.
  if (rule.status !== 'ACTIVE')
    return { eligible: false, reason: 'not-active' };

  // 2. Always-on rules are injected on every in-scope session, so silence in
  //    the serve ledger says nothing about them.
  if (rule.alwaysInject) return { eligible: false, reason: 'always-on' };

  // 2a. The person's own escape hatch, checked early on purpose. It sits above
  //     every evidence test because it is not one: the later criteria ask
  //     "does this rule's silence mean anything?", and this one says a whole
  //     class is not judged on silence at all. Ordering it below `not-measured`
  //     would attribute a deliberate decision to a gap in the ledger.
  //
  //     GOTCHA is the case that needs it. A gotcha's value is being there the
  //     one time somebody walks into the trap, so "no agent received it in 90
  //     days" is what success looks like.
  if (ctx.exemptKinds.has(rule.learningKind)) {
    return { eligible: false, reason: 'kind-exempt' };
  }

  // 3. Pushed, not pulled. `harbor sync` and the daemon tick write every
  //    in-scope Fact into the repo's agent memory directory, where Claude
  //    Code reads it with no recall and therefore no `session_retrieval_logs`
  //    row. Its silence in the serve ledger is evidence about the channel, not
  //    about the rule. Archiving it would stop the bundle carrying it, and
  //    `syncMemoryFilesToHome` would then delete the file from every machine.
  if (rule.fileDistributed)
    return { eligible: false, reason: 'file-distributed' };

  // 4. A bound rule's silence is ambiguous in exactly the wrong direction: a
  //    guardrail that nobody trips is a guardrail that is working.
  if (rule.citedByGuardrail)
    return { eligible: false, reason: 'guardrail-cited' };

  // 5. An auto-added rule nobody has reviewed stays out of this sweep. Review's
  //    pruning lane proposes it, which is the answer for a retirement that
  //    rests on statistics about the corpus.
  if (rule.autoProvisional) return { eligible: false, reason: 'provisional' };

  // 6. The author already decided this rule's lifetime; the expiry sweep will
  //    archive it on the date they chose, with their reason on the receipt.
  if (rule.expiresAt && rule.expiresAt.getTime() > ctx.now.getTime()) {
    return { eligible: false, reason: 'future-expiry' };
  }

  const cutoff = new Date(ctx.now.getTime() - ctx.days * DAY_MS);

  // 7. Measured. The workspace half (can the ledger vouch for the window) and
  //    the rule half (did the rule exist for all of it). A rule created inside
  //    the window has not had N days in which to be served.
  //
  //    Two reasons, not one, although both mean "no answer yet": the first is
  //    the whole workspace's roll-up having stalled, which needs a fix, and the
  //    second is one rule being new, which fixes itself.
  if (!windowCanAnswer(ctx.window, ctx.days, ctx.now)) {
    return { eligible: false, reason: 'not-measured' };
  }
  if (rule.createdAt.getTime() > cutoff.getTime()) {
    return { eligible: false, reason: 'younger-than-window' };
  }

  // 8. Its Space was worked in. A PROJECT rule in a Space nobody opened was
  //    never a candidate for being served, so its silence says nothing about
  //    the rule. `Space.lastRecallAt` is stamped even by a recall that
  //    served zero atoms, which is what makes it evidence of activity rather
  //    than of this rule's usefulness.
  if (rule.scopeLevel === 'PROJECT') {
    const spaceWasActive = rule.spaceIds.some((spaceId) => {
      const lastRecall = ctx.spaceLastRecallAt.get(spaceId);
      return !!lastRecall && lastRecall.getTime() > cutoff.getTime();
    });
    if (!spaceWasActive) return { eligible: false, reason: 'scope-idle' };
  }

  // 9. Silent. All three are real columns, so this is three field reads and
  //    not a manifest scan. It is computed here, in JS, not in the candidate
  //    query, which filters on `workspaceId` and `status` only.
  const lastSignOfLife = latest(
    rule.createdAt,
    rule.lastServedAt,
    rule.lastReviewedAt
  );
  if (lastSignOfLife.getTime() > cutoff.getTime()) {
    return { eligible: false, reason: 'recently-used' };
  }

  return { eligible: true, lastSignOfLife };
}

function latest(first: Date, ...rest: readonly (Date | null)[]): Date {
  let winner = first;
  for (const candidate of rest) {
    if (candidate && candidate.getTime() > winner.getTime()) winner = candidate;
  }
  return winner;
}

/**
 * Restoring a rule counts as a review.
 *
 * `lastReviewedAt` is the keep marker criterion 9 above reads as a sign of
 * life. Without this stamp, a person who rescues a rule from Knowledge on
 * Monday would watch the Sunday sweep archive it again, having changed
 * nothing. It lives beside the predicate because the read and the write of the
 * keep marker are one decision.
 *
 * Only on the ARCHIVED/DRAFT to ACTIVE transition, and only when the caller did
 * not say otherwise. Every route into `update()` is a person (the API, and
 * recommendation approval); machine restores go through `updateMany` on the
 * reconcile paths, which do not come here. An explicit `lastReviewedAt` in the
 * payload wins, because "still true" sends its own timestamp.
 */
export function restoreReviewStamp(
  becomingActive: boolean,
  explicit: Date | null | undefined
): { lastReviewedAt?: Date } {
  if (!becomingActive || explicit !== undefined) return {};
  return { lastReviewedAt: new Date() };
}
