/**
 * Capture a learning: the whole path, for every surface that records one.
 *
 * `StagingService.recordLearning` is the write; around it sit dedupe, emergence,
 * the contradiction gate, auto-insert per the workspace policy, and scope
 * resolution. A capture is never blocked: every enrichment step is best-effort.
 *
 * Once a row is consumed (`suggestedAt` stamped) it must not be touched again:
 * a second fan-out throws "already promoted". Each branch that consumes the row
 * owns its return.
 */

import {
  type AtomDomainClass,
  ConflictEntityType,
  ConflictLabel,
  ContextScopeLevel,
  ConventionCategory,
  LearningKind,
  RecommendationConfidence,
  RecommendationSourceType,
  RecommendationType,
} from '@prisma/client';

import { MAX_LEARNING_BODY_CHARS } from '@/lib/constants/learning-body';
import type { CaptureEvidence } from '@/lib/kg/capture-evidence';
import { mayNewestWinsSettle, type HoldReason } from '@/lib/kg/capture-policy';
import { horizonInCapture, resolveCaptureHorizon } from '@/lib/kg/horizon';
import { keptClaimAfterCorrection } from '@/lib/kg/kept-claim';
import {
  qualifyLearningTier,
  decideAutoInsert,
  parseReviewPolicy,
} from '@/lib/kg/qualify-learning';
import { findRiskyLearningContent } from '@/lib/kg/risky-learning';
import { attestStatedBy } from '@/lib/kg/stated-by';
import { workspacePii } from '@/lib/kg/workspace-people';
import { prisma } from '@/lib/utils/db';
import { trackKgEvent } from '@/lib/utils/kg-telemetry';
import logger from '@/lib/utils/logger';
import { resolveWorkspaceUsageActor } from '@/lib/utils/usage-actor';
import { AppError } from '@/middleware/error-handler';
import {
  incumbentAtomKey,
  readActiveIncumbent,
  type ConflictIncumbent,
} from '@/services/conflict-incumbent';
import {
  assertSpacesInWorkspace,
  resolveContextScope,
} from '@/services/context-scope-resolver';
import {
  resolveContradictsLiveAtom,
  type ContradictsLiveAtomResult,
} from '@/services/contradiction-gate';
import { conflictModelAvailable } from '@/services/contradiction.service';
import { newestWinsBudgetLeft } from '@/services/newest-wins-budget';
import {
  resolveReplacesTarget,
  type ReplacesTarget,
} from '@/services/replaces-target';
import { serviceRegistry } from '@/services/service-registry';
import { resolveSessionCaptureScope } from '@/services/session-retrieval-log.service';
import type {
  ConventionScope,
  StagedChunkRecord,
} from '@/services/staging.service';
import { WorkspaceAgentGovernanceService } from '@/services/workspace-agent-governance.service';
import { normalizeOriginUrl } from '@/utils/origin-url';

/**
 * The stage-1 score at or above which a DUPLICATE / REFINES neighbour holds a
 * capture for review. Below it the capture goes live beside the rule.
 *
 * The score is the stage-1 max of Levenshtein and cosine, not the classifier's
 * confidence. `KG_NEIGHBOUR_HOLD_MIN_SCORE` tunes it without a deploy.
 */
export const NEIGHBOUR_HOLD_MIN_SCORE =
  Number(process.env.KG_NEIGHBOUR_HOLD_MIN_SCORE) || 0.75;

/**
 * Shared auto-insert mechanics. The caller makes the decision; given `promote`,
 * this fans the staged chunk out to a PENDING recommendation, approves it as an
 * auto-insert attributed to the capturer, re-stamps the chunk `auto_insert`,
 * fires `kg_capture_auto_promoted`, and reports the outcome.
 *
 * Once `suggestSelected` has stamped the row it is durably PENDING, so a later
 * failure returns `pending`. Only a failed fan-out returns `skipped`; the row is
 * still plain-staged and the caller's normal path can fan it out.
 */
type AutoInsertOutcome =
  | { status: 'promoted'; chunk: StagedChunkRecord; conventionId: string }
  | { status: 'pending'; chunk: StagedChunkRecord }
  | { status: 'skipped'; chunk: StagedChunkRecord };

async function autoInsertStagedChunk(params: {
  row: StagedChunkRecord;
  sessionId: string;
  workspaceId: string;
  userId: string;
  scope: ConventionScope;
  autoProvisional: boolean;
  kind: LearningKind;
}): Promise<AutoInsertOutcome> {
  const stagingService = serviceRegistry.getStagingService();
  let row = params.row;
  let fannedOut = false;
  try {
    // Fan the chunk out to a PENDING recommendation (reusing suggestSelected so
    // originatorId + chunk linkage are set).
    const fan = await stagingService.suggestSelected({
      workspaceId: params.workspaceId,
      sessionId: params.sessionId,
      userId: params.userId,
      ids: [row.id],
      scopeByRow: { [row.id]: params.scope },
    });
    if (fan.suggested[0]) row = fan.suggested[0];
    // The row's `suggestedAt` is now stamped: any further failure leaves a
    // durable PENDING recommendation, so we own the outcome from here on.
    fannedOut = fan.suggested.length > 0;
    const recommendationId = fan.recommendationIds[0];
    if (recommendationId) {
      const promoted = await serviceRegistry
        .getRecommendationService()
        .autoPromoteLearning({
          recommendationId,
          workspaceId: params.workspaceId,
          capturingUserId: params.userId,
          autoProvisional: params.autoProvisional,
        });
      if (promoted) {
        // Row-level marker so a chat sidebar renders "Auto-added to your
        // memory" instead of a human "Approved". Best-effort in its OWN
        // try/catch: a cosmetic re-stamp failure must not discard a real
        // auto-insert (+ its telemetry) - recall is already correct here.
        try {
          const stamped = await stagingService.markChunkAutoInserted({
            id: row.id,
            workspaceId: params.workspaceId,
          });
          if (stamped) row = stamped;
        } catch (stampErr) {
          logger.warn(
            '[kg] auto-insert re-stamp failed; recall already correct',
            {
              err:
                stampErr instanceof Error ? stampErr.message : String(stampErr),
              workspaceId: params.workspaceId,
              sessionId: params.sessionId,
            }
          );
        }
        trackKgEvent('kg_capture_auto_promoted', {
          chunkId: row.id,
          workspaceId: params.workspaceId,
          kind: params.kind,
          conventionId: promoted.conventionId,
        });
        return {
          status: 'promoted',
          chunk: row,
          conventionId: promoted.conventionId,
        };
      }
    }
    // Fan-out ran but nothing was auto-inserted (dedup collapsed it, or the rec
    // was not PENDING): the learning is a durable PENDING recommendation.
    return { status: 'pending', chunk: row };
  } catch (err) {
    logger.warn(
      '[kg] auto-promote failed; capture continues on the normal path',
      {
        err: err instanceof Error ? err.message : String(err),
        workspaceId: params.workspaceId,
        sessionId: params.sessionId,
      }
    );
    // If the fan-out already stamped the chunk it is durably PENDING - own the
    // response so a downstream approve hiccup can't surface as a 409. Only fall
    // through (`skipped`) when the fan-out ITSELF failed.
    return fannedOut
      ? { status: 'pending', chunk: row }
      : { status: 'skipped', chunk: row };
  }
}

/**
 * Auto-resolve the capture scope for a recorded learning from the
 * session's resolved repo scope (the server-authoritative mirror of recall's
 * scope resolution). A bound-repo session logged its Space at recall;
 * here we default a shared-kind capture to THIS repo's Space (→ undefined)
 * instead of workspace, so a CLI/IDE capture lands in the repo's
 * Space. Returns no `scope` when nothing was resolved, and the caller keeps
 * the existing workspace default; `sessionOrigin` is the one repo the person's
 * prompts named, when a capture whose client sent no origin can be placed.
 */
async function resolveCaptureScope(args: {
  workspaceId: string;
  userId: string;
  sessionId: string;
  kind: LearningKind;
  /**
   * True for a surface whose capture session id is the one its recall was
   * logged under (a Slack remember). The CLI's `record_learning` session id
   * (jti) does not match the hook's recall log, so it is false there and the
   * recency fallback is allowed.
   */
  hasSidebar: boolean;
  /**
   * The CLI's git remote (stdio MCP forwards it). When this session logged no
   * recall of its own, resolve the bound Space straight from the RepoBinding -
   * deterministic, so a bound-repo capture scopes to its Space even without a
   * prior recall, and ahead of the cross-session recency guess. See
   * resolveContextScope.
   */
  originUrl?: string;
}): Promise<{ scope?: ConventionScope; sessionOrigin?: string }> {
  // Rung 1: the caller's git remote resolves to a RepoBinding (the same ladder
  // recall uses), so the capture takes the repo's Space. A repo across more
  // than one space stays workspace-scoped. It comes first because it is a
  // fact about this capture's repo; later rungs are memories of earlier recalls.
  if (typeof args.originUrl === 'string' && args.originUrl.length > 0) {
    const bound = await resolveContextScope({
      workspaceId: args.workspaceId,
      userId: args.userId,
      originUrl: args.originUrl,
      access: 'write',
    });
    if (bound.resolvedSpaceId) {
      return {
        scope: { level: 'space', spaceId: bound.resolvedSpaceId },
      };
    }
  }

  // Rung 2: what this session already resolved, through the one ladder that
  // owns it. A CLI `record_learning` arrives on a different key from the hook
  // that recalled, so it rejoins on the person's most recent recall. Both arms
  // prefer the repo's current binding over the space a row remembers; see
  // `resolveSessionCaptureScope`.
  const resolved = await resolveSessionCaptureScope(prisma, {
    workspaceId: args.workspaceId,
    userId: args.userId,
    sessionId: args.sessionId,
    allowRecentFallback: !args.hasSidebar,
  });
  // The repo the person's prompts named, for a capture whose client named none.
  return {
    ...(resolved.spaceId
      ? { scope: { level: 'space', spaceId: resolved.spaceId } as const }
      : {}),
    ...(resolved.originUrl ? { sessionOrigin: resolved.originUrl } : {}),
  };
}

export interface CaptureLearningParams {
  workspaceId: string;
  /**
   * The identity to ATTRIBUTE the capture to - already resolved to a real
   * `User` row by the caller.
   *
   * Deliberately not resolved here. The MCP surface has to survive a stale
   * dev token whose `sub` names a deleted user (`resolveRecorderUserId`); the
   * in-app agent has a live authenticated session and nothing to resolve. That
   * is a transport concern, and pushing it in here would make this service
   * responsible for a problem only one of its callers has.
   */
  userId: string;
  sessionId: string;
  kind: LearningKind;
  content: string;
  /**
   * Which FUNCTION this rule serves, stated by the agent or human that
   * recorded it. Optional and never defaulted: an absent classification stays
   * absent all the way to the column, where NULL renders as `unknown`.
   * `AtomDomainClass` carries the full reasoning.
   */
  domain?: AtomDomainClass;
  /**
   * Supporting material, stored as JSON. `unknown` mirrors
   * `StagingService.recordLearning` rather than narrowing: the shape has grown
   * twice (files → +snippets → +atomIds) and every caller that pinned it had to
   * be edited each time, for a value nothing in this path reads.
   */
  evidence?: CaptureEvidence;
  spaceId?: string;
  /** Already parsed and validated by the caller. */
  scope?: ConventionScope;
  /**
   * Whether to fan the capture out to the review queue immediately.
   *
   * Defaults to `!hasSidebar`: a surface with a review sidebar lets the human
   * pick scope and confirm the post, so auto-fanning behind their back is
   * wrong. A surface without one (CLI, headless, the webapp agent) has
   * `/context/review` as its only review surface, so not fanning out would make
   * the capture a black hole.
   */
  autoPost?: boolean;
  hasSidebar: boolean;
  /** The caller's git remote, when it has one (a deterministic scope backstop). */
  originUrl?: string;
  /**
   * Never let this capture go live unattended, whatever the workspace mode.
   *
   * It gates promotion only: the row is still staged and fanned out to
   * `/review`. Both the auto-insert in `captureLearning` and emergence's
   * auto-promote answer to it.
   */
  holdForReview?: boolean;
  /**
   * Why `holdForReview` is set.
   */
  holdReason?: HoldReason;
  /**
   * The words are the person's, attested, but the sentence is a detector's.
   * Enters on trial, as an agent's own conclusion does, instead of at the full
   * weight of a rule a person stated.
   *
   * A capture on trial never takes a live rule's place: one that contradicts a
   * live rule waits in Review beside it, since a detector may have misread a
   * question as a rule.
   */
  trial?: boolean;
  /**
   * When this stops being true, as the recorder said it ("Q3 2027",
   * "Thursday"). Absent, a date the content states after "until" is used
   * (`horizonInCapture`); absent both, the rule never expires. Rejected with a
   * 400 when it names no future day, rather than silently dropped.
   */
  until?: string;
  /**
   * The live rule this corrects, by id or by a phrase of it
   * (`resolveReplacesTarget`). It stands in for the contradiction detector's
   * answer, and the capture then takes the newest-wins path it would have
   * taken had the detector named that rule, with the same holds. Naming nothing or several, a phrase
   * too short to trust, or an `lrn_` id that is not the caller's, records the learning
   * anyway and says so (`replacesUnmatched`).
   */
  replaces?: string;
  /**
   * The agent's answers to a `needs_check` reply: one per rule or fact it was
   * shown, by id. Read only when there is no AI key; with one, the model decides.
   */
  checked?: ReadonlyArray<AgentCheck>;
  /**
   * The call came from a restricted client (a PUBLIC-profile bearer). Such a
   * client may not revoke, so its `replaces` never retires a
   * rule unattended either: the pair waits in Review.
   */
  restrictedClient?: boolean;
}

/**
 * The day the captured fact stops being true, or null.
 *
 * The explicit `until` wins over the sentence: it is the recorder's answer
 * to the question, and the sentence's date may be about something else.
 */
function captureValidUntil(
  until: string | undefined,
  content: string,
  now: Date
): Date | null {
  if (until !== undefined) {
    const iso = resolveCaptureHorizon(until, now);
    if (!iso) {
      throw new AppError(
        `until must name a future day, such as "2026-10-09", "Q3 2027" or "Thursday"; got "${until.slice(0, 80)}"`,
        400
      );
    }
    return new Date(iso);
  }
  const stated = horizonInCapture(content, now);
  return stated ? new Date(stated) : null;
}

/**
 * The rules a capture can collide with are the ones it would sit beside: a
 * Space capture is compared with that Space and the workspace-wide rules,
 * never another Space's (a Marketing note was held over an Engineering rule).
 * A workspace-wide capture still meets every Space's overrides, because it
 * would land over all of them.
 */
function gateTarget(scope: ConventionScope | undefined): {
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
} {
  return scope?.level === 'space'
    ? { scopeLevel: ContextScopeLevel.PROJECT, spaceId: scope.spaceId }
    : { scopeLevel: ContextScopeLevel.WORKSPACE, spaceId: null };
}

/**
 * A CONVENTION challenger filters by the `OTHER` category. The other kinds
 * carry no category at all, so they filter by none.
 */
function gateCategory(kind: LearningKind): ConventionCategory | null {
  return kind === LearningKind.CONVENTION ? ConventionCategory.OTHER : null;
}

function agentAnswerMap(
  checked: ReadonlyArray<AgentCheck> | undefined
): Map<string, ConflictLabel> {
  return new Map(
    (checked ?? []).map((c) => [c.against, RELATION_LABEL[c.relation]])
  );
}

/** How the agent reads its capture against one rule or fact it was shown. */
export type AgentRelation = 'same' | 'narrower' | 'new' | 'reverses';

/** One answer to a `needs_check` reply. */
export interface AgentCheck {
  readonly against: string;
  readonly relation: AgentRelation;
}

/** The classifier's label each answer stands for, so the gate runs unchanged. */
const RELATION_LABEL: Readonly<Record<AgentRelation, ConflictLabel>> = {
  same: ConflictLabel.DUPLICATE,
  narrower: ConflictLabel.REFINES,
  new: ConflictLabel.UNRELATED,
  reverses: ConflictLabel.CONTRADICTS,
};

/**
 * No AI key here, so the agent judges: nothing is saved yet, and these are the
 * live rules (or the fact) the capture sits beside. The agent calls again with
 * one `checked` answer for each. Only `captureLearningOrAsk` returns it.
 */
export interface NeedsCheckOutcome {
  status: 'needs_check';
  neighbours: Array<{ id: string; body: string }>;
}

/**
 * What happened to the capture. `reinforced` is a real success, not a no-op -
 * the workspace already knew this and the atom got stronger for being said again.
 */
export type CaptureLearningOutcome =
  | { status: 'reinforced'; atomId: string }
  /**
   * A reviewer dismissed this exact
   * body before. Nothing is staged: re-proposing it would re-open a decision a
   * person made, and the fan-out would have refused it anyway and left a
   * bricked row behind. The tool says so instead of inventing a `#ref`.
   */
  | {
      status: 'dismissed_before';
      recommendationId: string;
      dismissedAt: string | null;
    }
  | {
      status: 'recorded';
      chunk: StagedChunkRecord;
      /** Present only when auto-insert put it straight into the corpus. */
      autoPromoted?: true;
      conventionId?: string;
      /**
       * Present when the capture waits in Review: why,
       * as the row stores it. The reply prints its sentence.
       */
      holdReason?: HoldReason;
      /**
       * Present only when the contradiction gate held this capture: the live
       * rule it collides with. The recorder must be able to say why its capture
       * is not live; a held capture reported as a plain "queued" would tell the
       * user the opposite of what happened.
       */
      heldByContradiction?: HeldByContradiction;
      /**
       * Present when this capture replaced the live rule it collided with (`autoPromoted` and `conventionId` name the new
       * rule). The recorder says so, and where the old one can be put back:
       * its receipt on /knowledge. Every capture that would have gone live
       * does this, not only a person's correction; the field keeps its name
       * because the MCP server reads it.
       */
      replacedByCorrection?: {
        incumbentId: string;
        incumbentBody: string;
        /** The person said it, in words the hook attested; else the newer rule won. */
        byPerson: boolean;
        /**
         * What the correction left standing of the old
         * rule, kept as its own rule (live for a rule, in review for a fact).
         */
        keptBody?: string;
        keptLive?: boolean;
      };
      /**
       * `replaces` named no live rule the recorder may read (`none`), more than
       * one (`several`), or could not be looked up (`failed`). Nothing was
       * replaced.
       */
      replacesUnmatched?: Exclude<ReplacesTarget['status'], 'found'>;
    };

/**
 * The live rule a held capture collides with, as the recorder is told it.
 *
 * `incumbentBody` stays a string on purpose: released agent tools read its
 * `.length`, and a missing field would break them rather than hide anything.
 */
interface HeldByContradiction {
  incumbentId: string;
  incumbentBody: string;
}

/**
 * The reviewer's decision about this exact body, if there is one.
 * Hashed over the same cut the fan-out sends (`MAX_LEARNING_BODY_CHARS`), so a
 * long learning matches the row its earlier copy became. Any failure returns
 * null: a lookup must never block a capture.
 */
async function findDismissedBefore(
  workspaceId: string,
  content: string
): Promise<{ id: string; suppressedAt: Date | null } | null> {
  try {
    return await serviceRegistry
      .getRecommendationService()
      .findSuppressedByBody({
        workspaceId,
        body: content.slice(0, MAX_LEARNING_BODY_CHARS),
      });
  } catch (err) {
    logger.warn('[capture] dismissed-before lookup failed (fail-open)', {
      workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * A convention a person stated in so many words, as opposed to one the agent
 * concluded. The agent passes the person's line as `evidence.statedBy`; the
 * hook never does, though it vouches for the
 * words, and `captureLearning` drops any it did not (`attestStatedBy`).
 */
export function isPersonStated(
  kind: LearningKind,
  evidence: CaptureEvidence | undefined
): boolean {
  return kind === LearningKind.CONVENTION && Boolean(evidence?.statedBy);
}

/** `capturedBy` on a claim kept from a rule a correction replaced (3e). */
export const KEPT_CLAIM_CAPTURED_BY = 'correction-kept-claim';

/** What replaced a live rule, for the capture's reply. */
interface ReplacedRule {
  conventionId: string;
  incumbentBody: string;
  kept: KeptClaim | null;
}

/**
 * File the pair and settle it with the newer rule (see
 * {@link settleNewestWins}). The newer rule wins whoever wrote it; the receipt
 * names the person when they said it (`byPerson`).
 *
 * Returns null when the pair was not settled. On a failed settle the conflict
 * is routed and its owner is told now, so the capture reads as held. Once
 * settled, the old rule's author is told (`notifyRuleReplaced`).
 */
export async function replaceWithNewer(args: {
  workspaceId: string;
  userId: string;
  challengerRecommendationId: string;
  /** Read by the caller, before the settle archives it. */
  incumbent: ConflictIncumbent;
  label: ConflictLabel;
  newBody: string;
  detectorScore: number | undefined;
  byPerson: boolean;
  /** A connector's name ("Slack"), when the newer rule did not come from an agent. */
  from?: string;
}): Promise<ReplacedRule | null> {
  const { incumbent } = args;
  const conflict = await serviceRegistry
    .getRecommendationService()
    .recordAutoContradiction({
      workspaceId: args.workspaceId,
      challengerRecommendationId: args.challengerRecommendationId,
      incumbentAtomId: incumbent.id,
      incumbentEntityType: incumbent.entityType,
      detectorScore: args.detectorScore,
      label: args.label,
      personStated: args.byPerson,
      newestWins: true,
      notify: false,
      ...(args.from && { basisExtra: { newestWinsFrom: args.from } }),
    });
  if (!conflict) return null;
  let settled: NewestWinsSettle | null;
  try {
    settled = await settleNewestWins({
      workspaceId: args.workspaceId,
      userId: args.userId,
      conflictId: conflict.conflictId,
      incumbent,
      newBody: args.newBody,
    });
  } catch (err) {
    logger.warn('[capture] a newer rule did not replace the old one; routed', {
      workspaceId: args.workspaceId,
      conflictId: conflict.conflictId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  if (!settled) return null;
  return {
    conventionId: settled.conventionId,
    incumbentBody: incumbent.body,
    kept: settled.kept,
  };
}

/** What settling a conflict for the newer rule left live. */
interface NewestWinsSettle {
  conventionId: string;
  /** What the old rule said that the new one does not, kept as its own rule. */
  kept: KeptClaim | null;
}

/**
 * Settle one routed conflict for the newer rule, with the same
 * `resolveRoutedConflict` the keep-new button calls: the old rule gets the
 * archive, the receipt on /knowledge (with its Restore button), and the
 * propagation that tells every session that used it. What the old rule said
 * that the new one does not is kept as its own rule.
 *
 * The capture calls it when it files a pair; the weekday sweep calls it for a
 * pair already waiting (`conflict-newest-wins.service.ts`). `incumbent` is read
 * by the caller before this runs, because the settle archives it. Throws when
 * the settle fails, so each caller keeps its own fallback.
 */
export async function settleNewestWins(args: {
  workspaceId: string;
  /** Who the receipt says settled it: the newer rule's author. */
  userId: string;
  conflictId: string;
  incumbent: ConflictIncumbent;
  newBody: string;
}): Promise<NewestWinsSettle | null> {
  const resolved = await serviceRegistry
    .getRecommendationService()
    .resolveRoutedConflict({
      conflictId: args.conflictId,
      workspaceId: args.workspaceId,
      resolvedById: args.userId,
      action: 'KEEP_CHALLENGER',
      // The winner takes the old rule's place at its reach, enters on the
      // trial any unattended rule gets, and the receipt says a newer rule
      // replaced it: see `ResolveRoutedConflictArgs.newestWins`.
      newestWins: true,
    });
  // A memory wins as a memory; its id rides in `conventionId`, as
  // `autoPromoteLearning` already returns one.
  const winnerId = resolved.conventionId ?? resolved.factId;
  if (!winnerId) return null;
  const kept = await keepUntouchedClaim({
    workspaceId: args.workspaceId,
    userId: args.userId,
    incumbent: args.incumbent,
    correctionBody: args.newBody,
  });
  return { conventionId: winnerId, kept };
}

/**
 * A rule the sensor read as
 * narrower lands BESIDE the standing rule. Settle one routed pair filed as
 * REFINES with both sides live: the proposal goes live on the trial any
 * unattended rule gets, nothing is archived, no session is told. The label is
 * right about half the time, so a misread must not retire a live rule
 * unattended. Throws when the settle fails, so each caller keeps its own
 * fallback.
 */
export async function landBeside(args: {
  workspaceId: string;
  /** Who the record says settled it: the newer side's author. */
  userId: string;
  conflictId: string;
}): Promise<{ conventionId: string | null }> {
  const resolved = await serviceRegistry
    .getRecommendationService()
    .resolveRoutedConflict({
      conflictId: args.conflictId,
      workspaceId: args.workspaceId,
      resolvedById: args.userId,
      action: 'KEEP_BOTH',
      newestWins: true,
    });
  return {
    conventionId: resolved.conventionId ?? resolved.factId ?? null,
  };
}

/**
 * A repeat keeps the standing rule. Settle one
 * routed pair the sensor filed as a DUPLICATE by keeping the rule that was
 * already live: the newer side is dismissed (a proposal) or retired as a
 * repeat (a live rule), in the newer side's author's name, and the standing
 * rule is reinforced as a restatement already is. Throws when the settle
 * fails, so each caller keeps its own fallback.
 */
export async function keepStandingRule(args: {
  workspaceId: string;
  /** Who the record says settled it: the repeat's author. */
  userId: string;
  conflictId: string;
  incumbent: ConflictIncumbent;
}): Promise<void> {
  await serviceRegistry.getRecommendationService().resolveRoutedConflict({
    conflictId: args.conflictId,
    workspaceId: args.workspaceId,
    resolvedById: args.userId,
    action: 'KEEP_INCUMBENT',
    newestWins: true,
  });
  await reinforceRule(args.workspaceId, args.incumbent);
}

/** Best-effort: the settle already happened, and reinforcement is a nudge. */
async function reinforceRule(
  workspaceId: string,
  rule: Pick<ConflictIncumbent, 'entityType' | 'id' | 'spaceId'>
): Promise<void> {
  if (rule.entityType !== ConflictEntityType.CONVENTION) return;
  try {
    await serviceRegistry
      .getKnowledgeGraphService()
      .reinforceFromCaptureDedupe({
        workspaceId,
        spaceId: rule.spaceId ?? undefined,
        atomIds: [rule.id],
      });
  } catch (err) {
    logger.warn('[capture] the standing rule was not reinforced', {
      workspaceId,
      conventionId: rule.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * At capture, a repeat of a live rule is folded into that rule: reinforced,
 * its staged row dropped, and the recorder told "already known". Nothing is
 * replaced and nothing waits on /review.
 *
 * Returns null when the rule is not live, or could not be read, so the
 * caller takes the path it was on. Never throws.
 */
async function reinforceStandingRule(args: {
  workspaceId: string;
  row: StagedChunkRecord;
  conventionId: string;
  kind: LearningKind;
}): Promise<{ status: 'reinforced'; atomId: string } | null> {
  const { workspaceId, row, conventionId, kind } = args;
  let live: ConflictIncumbent | null;
  try {
    live = await readActiveIncumbent(prisma, workspaceId, {
      entityType: ConflictEntityType.CONVENTION,
      id: conventionId,
    });
  } catch (err) {
    logger.warn('[capture] could not read the rule a repeat restates', {
      workspaceId,
      conventionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  if (!live) return null;
  // The rule stands, so the repeat is already known whether or not the nudge
  // lands: the reinforce is a weight, not the claim. A failed reinforce used
  // to send the repeat down the path it was on, where the newer rule wins, so
  // one timed-out nudge archived a live rule for its own restatement.
  // Best-effort, as the sweep's `keepStandingRule` is.
  await reinforceRule(workspaceId, live);
  // The row is dropped, not queued: a repeat on /review is the noise this
  // policy exists to end. A failed drop leaves a staged row nobody reads, and
  // the capture is still, truthfully, already known.
  try {
    await serviceRegistry
      .getStagingService()
      .discardChunk({ id: row.id, workspaceId, mode: 'repeat' });
  } catch (err) {
    logger.warn('[capture] a repeat was reinforced but its row stayed', {
      workspaceId,
      chunkId: row.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  trackKgEvent('kg_capture_reinforced', {
    atomId: conventionId,
    workspaceId,
    kind,
  });
  return { status: 'reinforced', atomId: conventionId };
}

export interface KeptClaim {
  body: string;
  /** False when the auto-insert did not land it; it then waits on /review. */
  live: boolean;
}

/**
 * Keep what the correction did not take back.
 *
 * The old rule was retired for one claim; any other claim in it was never
 * contradicted. It is minted beside the new rule at the old rule's reach (a
 * rule for a rule, a memory for a fact) through the same auto-insert core, so
 * its /knowledge receipt has the same undo.
 *
 * Always on trial (`autoProvisional`): a model rewrote these words and nobody
 * read them. Never throws: the replacement already happened.
 */
async function keepUntouchedClaim(args: {
  workspaceId: string;
  userId: string;
  incumbent: ConflictIncumbent;
  correctionBody: string;
}): Promise<KeptClaim | null> {
  const { workspaceId, userId, incumbent } = args;
  try {
    const usageActor = await resolveWorkspaceUsageActor(workspaceId);
    const body = await keptClaimAfterCorrection({
      oldRule: incumbent.body,
      correction: args.correctionBody,
      pii: await workspacePii(workspaceId),
      meter: usageActor
        ? { workspaceId, userId: usageActor, feature: 'contradiction' }
        : undefined,
    });
    if (!body) return null;
    const isFact = incumbent.entityType === ConflictEntityType.FACT;
    const recommendations = serviceRegistry.getRecommendationService();
    const proposal = await recommendations.createProposal({
      type: isFact ? RecommendationType.FACT : RecommendationType.CONVENTION,
      body,
      category: incumbent.category,
      workspaceId,
      sourceType: RecommendationSourceType.CHAT,
      confidence: RecommendationConfidence.MEDIUM,
      capturedBy: KEPT_CLAIM_CAPTURED_BY,
      originatorId: userId,
      // The old rule's own reach, so keeping a claim never widens it.
      scopeLevel: incumbent.scopeLevel,
      ...(incumbent.spaceId ? { spaceId: incumbent.spaceId } : {}),
      relatedAtomIds: [incumbentAtomKey(incumbent)],
    });
    if (!proposal) return null;
    const promoted = await recommendations.autoPromoteLearning({
      recommendationId: proposal.id,
      workspaceId,
      capturingUserId: userId,
      autoProvisional: true,
    });
    return { body, live: promoted !== null };
  } catch (err) {
    logger.warn('[capture] kept no claim from the replaced rule', {
      workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * A rule a person stated that names a command
 * ("never push to master") becomes a guardrail suggestion.
 * Nothing switches on: a curator sees it on /guardrails with the person's words
 * and presses Stop it, or not.
 *
 * Fire and forget, and never a throw into capture (capture is never
 * blocked): the draft is a model call, and the rule is already live without it.
 * Anything the drafter does not answer now, the page's own pass asks later.
 */
function fileGuardrailSuggestion(
  workspaceId: string,
  conventionId: string
): void {
  const warn = (err: unknown): void => {
    logger.warn('[capture] guardrail suggestion for a stated rule failed', {
      workspaceId,
      conventionId,
      error: err instanceof Error ? err.message : String(err),
    });
  };
  try {
    serviceRegistry
      .getGuardrailSuggestionService()
      .draftRule(workspaceId, conventionId)
      .catch(warn);
  } catch (err) {
    warn(err);
  }
}

export async function captureLearning(
  params: CaptureLearningParams
): Promise<CaptureLearningOutcome> {
  const outcome = await captureWith(params, false);
  // Unreachable: only a caller that can be asked gets asked.
  if (outcome.status === 'needs_check') {
    throw new Error('captureLearning was asked to check with an agent');
  }
  return outcome;
}

/**
 * `captureLearning` for a caller that is an agent the reply can ask (the MCP
 * door). With no AI key, a capture beside live rules is not saved until the
 * agent has judged it against them (`needs_check`, answered in `checked`).
 */
export async function captureLearningOrAsk(
  params: CaptureLearningParams
): Promise<CaptureLearningOutcome | NeedsCheckOutcome> {
  return captureWith(params, true);
}

async function captureWith(
  params: CaptureLearningParams,
  agentCanCheck: boolean
): Promise<CaptureLearningOutcome | NeedsCheckOutcome> {
  const named = params.replaces
    ? await resolveReplacesTarget({
        workspaceId: params.workspaceId,
        userId: params.userId,
        replaces: params.replaces,
      })
    : null;
  const namedRule = named?.status === 'found' ? named.rule : null;
  const namedMayRetire = namedRule !== null && params.restrictedClient !== true;
  const outcome = await captureAgainst(
    params,
    namedRule,
    namedMayRetire,
    agentCanCheck
  );
  return named && named.status !== 'found' && outcome.status === 'recorded'
    ? { ...outcome, replacesUnmatched: named.status }
    : outcome;
}

/**
 * The capture, with `namedRule` the live rule the recorder said this replaces
 * (#38b), or null to let the contradiction detector find one.
 * `namedMayRetireByRole` says whether the recorder's access would let it take
 * that rule's place unattended; the person's own words are asked below.
 */
async function captureAgainst(
  params: CaptureLearningParams,
  namedRule: ConflictIncumbent | null,
  namedMayRetireByRole: boolean,
  agentCanCheck: boolean
): Promise<CaptureLearningOutcome | NeedsCheckOutcome> {
  const {
    workspaceId,
    userId,
    sessionId,
    kind,
    content,
    domain,
    evidence: claimedEvidence,
    spaceId,
    scope: parsedScope,
    hasSidebar,
    originUrl,
    holdForReview: callerHold = false,
    holdReason: callerHoldReason,
    trial = false,
    until,
  } = params;

  // The write-side scope check, first because everything below persists. Both
  // ids that can aim at a Space are checked (`scope.spaceId` and `spaceId`)
  // because they land on two different tables. It lives here, not in the HTTP
  // controller, so callers whose scope is model-chosen are guarded too.
  await assertSpacesInWorkspace({
    workspaceId,
    spaceIds: [
      parsedScope?.level === 'space' ? parsedScope.spaceId : null,
      spaceId,
    ],
  });

  // Before anything persists, so an unreadable `until` refuses the call
  // instead of staging a row that silently never expires.
  const validUntil = captureValidUntil(until, content, new Date());

  // The person's words keep the person's weight only when the prompt hook saw
  // them typed (`stated-by.ts`). Here, before anything reads `evidence`, so no
  // door into capture can carry an unchecked quote past it; words nobody
  // vouched for become a snippet and the rule enters on trial.
  const { evidence, check: statedByCheck } = await attestStatedBy(
    claimedEvidence,
    { workspaceId, userId }
  );
  // A capture replaces the rule it reverses. The guards against a hostile file are the burst
  // limit, the holds below, Restore, and the notice to the old rule's author.
  // Replacing also needs the capture to be the attested line, adding no words
  // of its own (`capturedWithinStated`).
  const namedOverBudget =
    namedMayRetireByRole && !(await newestWinsBudgetLeft(workspaceId, userId));
  const namedMayRetire = namedMayRetireByRole && !namedOverBudget;

  // A learning that carries a download or install step, a dangerous shell
  // command or a secret waits for a person in every mode
  // (see `risky-learning.ts`). Read before anything persists, because emergence
  // can promote from inside `recordLearning`.
  const riskyContent = findRiskyLearningContent(content);
  const holdForReview = callerHold || riskyContent !== null;
  // What holds it whatever the mode: the caller's reason first, then the content's.
  const heldWhateverTheMode: HoldReason | null = callerHold
    ? (callerHoldReason ?? riskyContent)
    : riskyContent;

  const autoPost =
    typeof params.autoPost === 'boolean' ? params.autoPost : !hasSidebar;

  // T5b - when the caller passed no explicit scope, auto-resolve THIS session's
  // repo scope (→ its Space) server-side: the write-side mirror of recall's
  // originUrl→RepoBinding resolution. An explicit `scope` always wins.
  const { scope: autoScope, sessionOrigin } = parsedScope
    ? {}
    : await resolveCaptureScope({
        workspaceId,
        userId,
        sessionId,
        kind,
        hasSidebar,
        originUrl,
      });
  const resolvedScope = parsedScope ?? autoScope;

  // The fan-out (suggestSelected) requires a scope per row. When auto-posting
  // without a resolved scope, default to workspace so the review queue still
  // gets the row; the person narrows it at approval. When not auto-posting, keep
  // the resolved scope as a pre-fill (undefined lets the sidebar chip pick).
  const effectiveScope: ConventionScope | undefined =
    resolvedScope ?? (autoPost ? { level: 'workspace' } : undefined);

  /**
   * Nobody stated a scope and nothing resolved one, so the workspace above is a
   * queue pre-fill and not an answer. "True for every repo" is a decision a
   * person makes; "could not work out which repo" is the absence of one.
   *
   * It gates auto-insert only, never the capture: the row is still staged,
   * fanned out and visible at `/review`. Every live workspace atom therefore
   * traces to somebody choosing it (an explicit `scope`, a chip, or an
   * approval). Uniform across kinds, including Fact rows.
   */
  const scopeUnresolved = !resolvedScope;

  // A reviewer's dismiss is remembered here, before anything is
  // staged. Fail-open like the live-atom dedupe below it: a lookup that throws
  // must never cost a capture, so an error logs and the learning is staged.
  const dismissedBefore = await findDismissedBefore(workspaceId, content);
  if (dismissedBefore) {
    trackKgEvent('kg_capture_dismissed_before', {
      workspaceId,
      kind,
      recommendationId: dismissedBefore.id,
    });
    return {
      status: 'dismissed_before',
      recommendationId: dismissedBefore.id,
      dismissedAt: dismissedBefore.suppressedAt?.toISOString() ?? null,
    };
  }

  // No AI key: the agent that is recording this judges it against the rules
  // it would sit beside, before anything is saved, so an unanswered capture
  // leaves nothing behind. A rule the recorder named (`replaces`) is already
  // its answer. Callers that cannot be asked take the lexical check instead.
  const agentAnswers = agentAnswerMap(params.checked);
  const target = gateTarget(effectiveScope);
  const agentChecks =
    agentCanCheck && params.replaces === undefined && !conflictModelAvailable();
  if (agentChecks) {
    const neighbours = await serviceRegistry
      .getContradictionService()
      .neighboursToCheck({
        workspaceId,
        target,
        category: gateCategory(kind),
        body: content,
      });
    const unanswered = neighbours.filter((n) => !agentAnswers.has(n.id));
    if (unanswered.length > 0) {
      return { status: 'needs_check', neighbours: unanswered };
    }
  }

  const captureOrigin = originUrl ?? sessionOrigin;
  const stagingService = serviceRegistry.getStagingService();
  const outcome = await stagingService.recordLearning({
    workspaceId,
    sessionId,
    userId,
    kind,
    content,
    domain,
    // The origin is stored as well as applied to scope, because it says what the
    // rule's file references are relative to. Stamped even when the repo is
    // unbound, so a later binding makes the capture decidable. When the client
    // sent none, the one repo the person's prompt hooks named is used
    // (`soleRepoOrigin`), since Codex and Cursor carry no origin header.
    originRepoUrl: captureOrigin
      ? normalizeOriginUrl(captureOrigin)
      : undefined,
    evidence: evidence ?? undefined,
    spaceId,
    // Emergence can promote from inside the write, so the hold goes in.
    holdForReview,
    holdReason: heldWhateverTheMode ?? undefined,
    validUntil,
  });

  // The capture restated an already-live rule: it was reinforced and no staged
  // row exists. Nothing to scope or auto-post; tell the caller it's already
  // known so the tool can say so instead of inventing a #ref.
  if (outcome.status === 'reinforced') {
    // A dedupe hit is still a capture event, one that landed on an existing
    // atom rather than a new staged row.
    trackKgEvent('kg_capture_reinforced', {
      atomId: outcome.atomId,
      workspaceId,
      kind,
    });
    return { status: 'reinforced', atomId: outcome.atomId };
  }

  let row = outcome.chunk;
  // The capture itself (distinct from a downstream promote). Carries the
  // trigger `kind` so captures/session can be sliced by CONVENTION/PATTERN/
  // GOTCHA/FACT.
  trackKgEvent('kg_capture_recorded', {
    chunkId: row.id,
    workspaceId: row.workspaceId,
    kind,
    scope: effectiveScope ? effectiveScope.level : null,
    // `scope: 'workspace'` is now two populations (stated vs pre-filled) and the
    // review-friction question below is answered from this field, not that one.
    scopeUnresolved,
    autoPost,
    // How often an agent's quote of the person matches what the hook saw: the
    // number the honour runs read, and the one a too-strict match shows.
    statedBy: statedByCheck,
    // How often the risky-content hold fires, and on what.
    riskyContent,
  });

  // A convention capture can trigger emergence inside recordLearning, which
  // fans the seed chunk out and stamps `suggestedAt`. The learning is then
  // durably captured; the autoPost fan-out on that consumed row would 409, so
  // return success here.
  if (row.suggestedAt) {
    return { status: 'recorded', chunk: row };
  }

  // Auto-insert per the workspace capture policy, for every kind. The workspace
  // mode sets how aggressive it is, the review policy is an independent gate,
  // and a contradiction always flags. Best-effort: a failure leaves the learning
  // PENDING. `heldFor` is the first hold that applies.
  let heldFor: HoldReason = 'no_author';
  if (row.userId) {
    heldFor = 'check_failed';
    let promote = false;
    // Would it have gone live had it not reversed a live rule? Every other
    // hold (mode, review policy, scope, risk) still applies.
    let landsUncontested = false;
    // The same answer with the scope gate taken out too. A capture that named
    // no Space may still take the place of a workspace-wide rule it reverses:
    // the new rule reaches exactly as far as the old one did.
    let landsInPlace = false;
    // The sensor's result, for every kind. Null when the decision threw (safe
    // fall-through).
    let contradiction: ContradictsLiveAtomResult | null = null;
    // The admission-facing half: the same verdict, kept under a second name
    // because it answers a different question (what may land unattended). Hoisted
    // so the auto-record branch below the try can read the detector's incumbent.
    let admissionContradiction: ContradictsLiveAtomResult | null = null;
    // May the recorder retire the rule the detector found? False until
    // asked, so a check that threw never retires one.
    let detectedMayRetire = false;
    try {
      const governance = new WorkspaceAgentGovernanceService();
      const { kgAutoModeCeiling, reviewPolicy } =
        await governance.getCaptureSettings(workspaceId);
      // The capture inlet always gets the semantic detector
      // (`contradiction-gate.ts` `isCaptureInlet`), for every shared kind. A
      // rule the recorder named is the answer, so the detector is not asked.
      contradiction = namedRule
        ? {
            contradicts: true,
            incumbent: {
              id: namedRule.id,
              body: namedRule.body,
              entityType: namedRule.entityType,
            },
          }
        : null;
      contradiction ??= await resolveContradictsLiveAtom({
        workspaceId,
        target: gateTarget(effectiveScope),
        category: gateCategory(kind),
        body: content,
        agentAnswers: agentAnswers.size > 0 ? agentAnswers : undefined,
        // An agent worked in a real repo and asserted this. Naming the source
        // turns the detector's clean verdicts into corroboration.
        realitySource: {
          label: 'a learning an agent session recorded',
          ref: sessionId,
        },
      });
      // Every shared kind is held on a contradiction. A hold is not a rejection:
      // `qualifyLearningTier` routes it to Tier C and `decideAutoInsert` flags
      // it, so the capture lands in the review queue. The cost of being wrong is
      // one row waiting; not holding would auto-insert a rule beside the live
      // rule it contradicts.
      admissionContradiction = contradiction;
      const contradicts = admissionContradiction?.contradicts ?? false;
      const decide = (
        contradictsLiveAtom: boolean,
        scopeAnswered = !scopeUnresolved
      ): boolean => {
        // `emergenceAuthorCount: 0` is accurate, not a stub: a single capture
        // cannot know how many other authors recorded the same rule. Emergence is
        // detected by `staging.maybeAutoPromoteEmergence`, which owns the
        // cluster query and passes a real count.
        const tier = qualifyLearningTier({
          kind,
          contradictsLiveAtom,
          emergenceAuthorCount: 0,
          // An agent capture, not an ingest inlet: a person wrote the text in an
          // authenticated session, and it is a learning the agent observed.
          senderIsUnauthenticated: false,
          atomIsAgentDirective: false,
          // An agent capture has no quote/item split: the person in the session
          // is the author of the captured text.
          quoteAuthorIsUnverified: false,
        });
        // Workspace mode is authoritative for all tiers; compose it with the
        // review gate (stricter wins). A contradiction always flags.
        return (
          // A held capture, or one carrying risky content, waits for a
          // person whatever the mode; `auto` must not be able to overrule it.
          !holdForReview &&
          // An unresolved scope is held for a human, whatever the policy says.
          // Kept apart from `decideAutoInsert`, which judges the content; this
          // judges the destination, and `auto` mode would overrule it there.
          scopeAnswered &&
          decideAutoInsert({
            tier,
            kind,
            contradictsLiveAtom,
            workspaceMode: kgAutoModeCeiling,
            reviewPolicy: parseReviewPolicy(reviewPolicy),
            // `userId` is the person in the workspace whose session recorded this.
            identityIsTrusted: true,
          }) === 'promote'
        );
      };
      promote = decide(contradicts);
      // A memory settles like a rule: it wins as a memory
      // (`resolveConflictTx`), whichever kind it reverses.
      landsUncontested = contradicts && decide(false);
      landsInPlace = contradicts && decide(false, true);
      // `decide(false)` false with the two holds above answered is the mode or
      // the review policy. Only read when the capture waits.
      heldFor =
        heldWhateverTheMode ??
        (scopeUnresolved
          ? 'no_space'
          : !decide(false)
            ? 'manual'
            : contradicts
              ? 'contradiction'
              : 'check_failed');
      // A rule the detector found is retired only by a person in the
      // rule's Spaces, under the burst limit, so an agent cannot retire a shared
      // rule by leaving it unnamed. A restricted client and a burst each wait
      // for a person under their own reason, which the newest-wins job leaves
      // alone, as `named_rule` does below.
      const detected =
        namedRule === null && contradicts
          ? admissionContradiction?.incumbent
          : undefined;
      if (detected) {
        const rule = await readActiveIncumbent(prisma, workspaceId, {
          entityType: detected.entityType,
          id: detected.id,
        });
        const restricted = params.restrictedClient === true;
        const mayReplace = rule !== null && !restricted;
        const withinBudget =
          mayReplace && (await newestWinsBudgetLeft(workspaceId, userId));
        detectedMayRetire = mayReplace && withinBudget;
        if (
          rule !== null &&
          !detectedMayRetire &&
          mayNewestWinsSettle(heldFor)
        ) {
          heldFor = restricted
            ? 'client_reverses_rule'
            : mayReplace
              ? 'burst'
              : 'reverses_rule';
        }
      }
    } catch (err) {
      logger.warn('[kg] auto-mode decision failed; using normal capture path', {
        err: err instanceof Error ? err.message : String(err),
        workspaceId,
        sessionId,
      });
    }
    // A rule named in `replaces` that its recorder could not have retired waits
    // for a person, and the proposal says so. A reason the newest-wins job would
    // settle gives way to it; one it never settles (a secret)
    // stays.
    if (namedRule !== null && !namedMayRetire && mayNewestWinsSettle(heldFor)) {
      heldFor =
        params.restrictedClient === true
          ? 'client_reverses_rule'
          : namedOverBudget
            ? 'burst'
            : 'named_rule';
    }

    // A capture that would go live next to a close DUPLICATE or REFINES
    // neighbour is held for a person instead. The label is not fully trusted
    // (it can call a duplicate or a contradiction "REFINES"), so it only picks
    // the card's wording and the reviewer decides. Only a capture about to
    // auto-insert is held; see `NEIGHBOUR_HOLD_MIN_SCORE` for "close".
    const nearest = admissionContradiction?.nearest;
    const agentJudged = agentAnswers.size > 0 && !conflictModelAvailable();
    // A close neighbour holds a capture only when it is a repeat, folded into
    // the standing rule below. One read as narrower (REFINES) lands beside the
    // old rule: the label can be wrong, so it must not retire a live rule
    // unattended. Under the floor, a neighbour is no hold at all.
    const neighbour =
      promote &&
      !admissionContradiction?.contradicts &&
      nearest &&
      nearest.label === 'DUPLICATE' &&
      // A correction (`trial`) folds on the label alone: it is a short sentence
      // against a usually long rule, so rewordings score under the floor.
      (trial ||
        // The agent itself said "the same rule": no score to second-guess.
        agentJudged ||
        nearest.score >= NEIGHBOUR_HOLD_MIN_SCORE)
        ? nearest
        : undefined;
    const hold =
      admissionContradiction?.contradicts && admissionContradiction.incumbent
        ? {
            incumbentAtomId: admissionContradiction.incumbent.id,
            incumbentEntityType: admissionContradiction.incumbent.entityType,
            label: ConflictLabel.CONTRADICTS,
            score: admissionContradiction.score,
          }
        : neighbour
          ? {
              incumbentAtomId: neighbour.conventionId,
              incumbentEntityType: ConflictEntityType.CONVENTION,
              label: ConflictLabel[neighbour.label],
              score: neighbour.score,
            }
          : null;

    // A repeat keeps the standing rule. The capture is the same rule said again
    // (DUPLICATE, at a close score), so the live rule is reinforced and the
    // recorder hears "already known". Fail-open: a rule that went away leaves
    // the capture on the path it was on.
    if (neighbour) {
      const repeat = await reinforceStandingRule({
        workspaceId,
        row,
        conventionId: neighbour.conventionId,
        kind,
      });
      if (repeat) return repeat;
    }

    if (promote && !neighbour) {
      const autoInsert = await autoInsertStagedChunk({
        row,
        sessionId,
        workspaceId,
        userId,
        // An explicit chip scope, else the session's auto-resolved repo scope.
        // The `??` only narrows the type: `promote` is false whenever
        // `resolvedScope` is undefined.
        scope: resolvedScope ?? { level: 'workspace' },
        // Kinds enter provisional (earn or decay), memories included. A
        // convention a person stated enters at full weight, carried in
        // `evidence.statedBy` once the prompt hook vouched for the words
        // (`attestStatedBy`); an agent's own conclusion has to earn its weight.
        autoProvisional: trial || !isPersonStated(kind, evidence),
        kind,
      });
      row = autoInsert.chunk;
      if (autoInsert.status === 'promoted') {
        if (isPersonStated(kind, evidence)) {
          fileGuardrailSuggestion(workspaceId, autoInsert.conventionId);
        }
        return {
          status: 'recorded',
          chunk: row,
          autoPromoted: true,
          conventionId: autoInsert.conventionId,
        };
      }
      if (autoInsert.status === 'pending') {
        return { status: 'recorded', chunk: row };
      }
      // status === 'skipped': fall through to the normal capture path below.
    } else if (hold) {
      // A semantic contradiction or a neighbour (see `hold` above) held this
      // capture. Fan it out to a PENDING rec, so it lands in the review queue
      // rather than as a silent staged chunk, and record the structured
      // AtomConflict for the owner inbox. Best-effort: a failure falls through
      // to the normal capture path.
      try {
        const { suggested, recommendationIds } =
          await stagingService.suggestSelected({
            workspaceId,
            sessionId,
            userId,
            ids: [row.id],
            // A flagged contradiction is always fanned out, so it needs a scope.
            // `effectiveScope` can be undefined here; default to workspace (the
            // owner re-scopes at resolve time). Without one, `suggestSelected`
            // throws "Rows missing scope" and the AtomConflict never records.
            scopeByRow: {
              [row.id]: effectiveScope ?? { level: 'workspace' },
            },
            holdReason: heldFor,
          });
        // suggestSelected succeeded, so the row is durably suggested. From here
        // this branch owns a success response: falling through would re-touch
        // the consumed row and 409 (see the `row.suggestedAt` guard above).
        // `recordAutoContradiction` is best-effort in its own try/catch. An empty
        // `recommendationIds` means a race already suggested the row; report
        // success without re-recording.
        const challengerRecId = recommendationIds[0];
        // Only a real contradiction is quoted back to the recorder as "not
        // live": a neighbour hold reverses nothing and has no `incumbent`.
        const contradicted =
          admissionContradiction?.contradicts &&
          admissionContradiction.incumbent;
        // The newer rule wins a contradiction: a capture that would have gone
        // live had it collided with nothing replaces the rule it reverses
        // (`landsUncontested`), at that rule's reach. Every other hold still
        // waits for a person. `landsInPlace` covers a capture with no Space. A
        // repeat that reaches here never replaces the rule it restates.
        const wouldLand = contradicted ? landsUncontested : promote;
        const mayLandInPlace = contradicted ? landsInPlace : false;
        const byPerson = statedByCheck === 'attested';
        let replaced: ReplacedRule | null = null;
        // The old rule went away between the sensor and here (a settle, a
        // sweep, a person). A capture that would have gone live then goes live
        // on its own, as it would have with nothing in its way; nothing is
        // filed against a rule that is not there.
        let landedAlone: string | null = null;
        let incumbentGone = false;
        if (challengerRecId) {
          try {
            // Read before the settle archives it: 3e needs its body, scope
            // and kind.
            const incumbent =
              wouldLand || mayLandInPlace
                ? await readActiveIncumbent(prisma, workspaceId, {
                    entityType: hold.incumbentEntityType,
                    id: hold.incumbentAtomId,
                  })
                : null;
            incumbentGone = (wouldLand || mayLandInPlace) && incumbent === null;
            // A detector's sentence (`trial`) never retires a live rule
            // unattended, nor does a named or detected rule its recorder could
            // not have retired.
            const keepOld = hold.label === ConflictLabel.DUPLICATE || trial;
            const mayTakeItsPlace =
              incumbent !== null &&
              !keepOld &&
              (namedRule === null ? detectedMayRetire : namedMayRetire);
            if (incumbent && mayTakeItsPlace) {
              replaced = await replaceWithNewer({
                workspaceId,
                userId,
                challengerRecommendationId: challengerRecId,
                incumbent,
                label: hold.label,
                newBody: content,
                detectorScore: hold.score,
                byPerson,
              });
            } else if (wouldLand && !incumbent) {
              const promoted = await serviceRegistry
                .getRecommendationService()
                .autoPromoteLearning({
                  recommendationId: challengerRecId,
                  workspaceId,
                  capturingUserId: userId,
                  autoProvisional: trial || !isPersonStated(kind, evidence),
                });
              landedAlone = promoted?.conventionId ?? null;
            } else if (incumbent || !mayLandInPlace) {
              await serviceRegistry
                .getRecommendationService()
                .recordAutoContradiction({
                  workspaceId,
                  challengerRecommendationId: challengerRecId,
                  incumbentAtomId: hold.incumbentAtomId,
                  incumbentEntityType: hold.incumbentEntityType,
                  detectorScore: hold.score,
                  label: hold.label,
                  ...((heldFor === 'reverses_rule' ||
                    heldFor === 'named_rule' ||
                    heldFor === 'client_reverses_rule' ||
                    heldFor === 'burst') && { awaitsPerson: true }),
                });
            }
            // `mayLandInPlace` with the old rule gone: a capture with no Space
            // has no place to take, so it waits for a person as it would have.
          } catch (err) {
            logger.warn(
              '[kg] Tier-C auto-contradiction record failed; learning stays queued',
              {
                err: err instanceof Error ? err.message : String(err),
                workspaceId,
                sessionId,
              }
            );
          }
        }
        if (replaced) {
          if (isPersonStated(kind, evidence)) {
            fileGuardrailSuggestion(workspaceId, replaced.conventionId);
          }
          return {
            status: 'recorded',
            chunk: suggested[0] ?? row,
            autoPromoted: true,
            conventionId: replaced.conventionId,
            replacedByCorrection: {
              incumbentId: hold.incumbentAtomId,
              incumbentBody: replaced.incumbentBody,
              byPerson,
              ...(replaced.kept && {
                keptBody: replaced.kept.body,
                keptLive: replaced.kept.live,
              }),
            },
          };
        }
        if (landedAlone) {
          if (isPersonStated(kind, evidence)) {
            fileGuardrailSuggestion(workspaceId, landedAlone);
          }
          trackKgEvent('kg_capture_auto_promoted', {
            chunkId: row.id,
            workspaceId,
            kind,
            conventionId: landedAlone,
          });
          return {
            status: 'recorded',
            chunk: suggested[0] ?? row,
            autoPromoted: true,
            conventionId: landedAlone,
          };
        }
        return {
          status: 'recorded',
          chunk: suggested[0] ?? row,
          holdReason: heldFor,
          ...(contradicted &&
            !incumbentGone && {
              heldByContradiction: {
                incumbentId: contradicted.id,
                incumbentBody: contradicted.body,
              },
            }),
        };
      } catch (err) {
        // suggestSelected itself failed, so the row was not consumed and it is
        // safe to fall through to the normal capture path (the learning stays
        // PENDING).
        logger.warn(
          '[kg] Tier-C auto-contradiction fan-out failed; using normal capture path',
          {
            err: err instanceof Error ? err.message : String(err),
            workspaceId,
            sessionId,
          }
        );
      }
    }
  }

  if (effectiveScope) {
    row = await stagingService.updateStagedFields({
      id: row.id,
      workspaceId,
      sessionId,
      userId,
      scope: effectiveScope,
    });
  }

  if (autoPost) {
    const result = await stagingService.suggestSelected({
      workspaceId,
      sessionId,
      userId,
      ids: [row.id],
      scopeByRow: effectiveScope ? { [row.id]: effectiveScope } : undefined,
      holdReason: heldFor,
    });
    if (result.suggested[0]) row = result.suggested[0];
    return { status: 'recorded', chunk: row, holdReason: heldFor };
  }

  return { status: 'recorded', chunk: row };
}
