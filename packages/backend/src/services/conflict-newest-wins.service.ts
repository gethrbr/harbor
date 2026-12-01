import {
  ConflictLabel,
  ConflictResolution,
  ContextScopeLevel,
  LearningKind,
  RecommendationSourceType,
  RecommendationStatus,
  RecommendationType,
} from '@prisma/client';

import {
  isHoldReason,
  mayNewestWinsSettle,
  type HoldReason,
} from '@/lib/kg/capture-policy';
import {
  decideAutoInsert,
  isKgAutoMode,
  MALFORMED_MODE_FALLBACK,
  parseReviewPolicy,
  qualifyLearningTier,
  type KgAutoMode,
  type ReviewPolicy,
} from '@/lib/kg/qualify-learning';
import { findRiskyLearningContent } from '@/lib/kg/risky-learning';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { REDACTED } from '@/lib/utils/secret-patterns';
import {
  readActiveIncumbent,
  type ConflictIncumbent,
} from '@/services/conflict-incumbent';
import {
  keepStandingRule,
  landBeside,
  settleNewestWins,
} from '@/services/learning-capture.service';
import { newestWinsBudgetLeft } from '@/services/newest-wins-budget';
import type { RoutedConflictDTO } from '@/services/recommendation.service';
import { serviceRegistry } from '@/services/service-registry';

/**
 * The conflicts already waiting on /review are settled the way a capture settles
 * a new one. A contradiction is won by the newer rule, which takes the old
 * rule's place; a repeat keeps the standing rule; a rule read as narrower lands
 * beside it.
 *
 * It runs hourly (`jobs/settle-conflicts.job.ts`), and an operator can run it by
 * hand with `npm run jobs:settle-conflicts`. A capture settles its own conflict
 * the minute it is filed, so what reaches this is the pairs still waiting and
 * the pairs other writers file (emergence, a supersession between two live
 * rules).
 *
 * A conflict is settled only when the newer rule would have gone live on its
 * own. The conflict was one reason it waited; the workspace's settings may be
 * another, and those still hold: the workspace mode and review policy, an agent
 * key, risky content, and two sides in different Spaces. A fact settles like a
 * rule, and wins as a fact. Each is re-read here from what the proposal kept,
 * because the capture's own answer was never stored.
 */

/** One page of the backlog. The run pages until the backlog is read. */
const PAGE = 200;

/**
 * What a workspace that never saved its settings runs on: the row's own
 * defaults (`schema.prisma`, `WorkspaceAgentSettings`), which is exactly the
 * row `getOrCreateSettings` would have written for it.
 */
const SETTINGS_ROW_DEFAULTS = { kgAutoMode: 'hybrid', reviewPolicy: 'none' };

/** The kinds a proposal can settle as. A skill is absent on purpose. */
const RULE_KIND: Partial<Record<RecommendationType, LearningKind>> = {
  [RecommendationType.CONVENTION]: LearningKind.CONVENTION,
  [RecommendationType.PATTERN]: LearningKind.PATTERN,
  [RecommendationType.GOTCHA]: LearningKind.GOTCHA,
  // A memory goes live on trial like a rule, and a
  // settle puts it live as a memory (`resolveConflictTx`).
  [RecommendationType.FACT]: LearningKind.FACT,
};

/** The proposal types that can settle, for a query over the queue. */
export const RULE_TYPES = Object.keys(RULE_KIND) as RecommendationType[];

export interface NewestWinsRunSummary {
  /** True when nothing was settled: the counts say what would have been. */
  dryRun: boolean;
  /** Open conflicts the run read, over every page. */
  scanned: number;
  workspaces: number;
  /** Settled for the newer rule. */
  settled: number;
  /** A repeat: the standing rule stayed, the newer side was dismissed or retired. */
  keptOld: number;
  /** A narrower rule: both sides live, nothing archived. */
  landedBeside: number;
  /** The newer rule would not have gone live on its own, so a person decides. */
  leftForPerson: number;
  /** Not on /review any more, or a side went away before this run reached it. */
  skippedNotLive: number;
  failed: number;
  durationMs: number;
}

/** The workspace's own answer to "may an agent's rule go live unattended". */
export interface AdmissionGate {
  mode: KgAutoMode;
  reviewPolicy: ReviewPolicy;
}

/** The proposal fields the holds are re-read from. */
export interface ChallengerProposal {
  type: RecommendationType;
  body: string;
  sourceType: RecommendationSourceType | null;
  scopeLevel: ContextScopeLevel | null;
  spaceId: string | null;
  originatorId: string | null;
  /** Why the capture waited, as it stored it. */
  holdReason: string | null;
}

/** What to do with a pair whose newer side may be settled unattended. */
interface Decision {
  /** Who the record says settled it: the newer side's author. */
  authorId: string;
  /**
   * A contradiction replaces the standing rule; a repeat keeps it; a rule read
   * as narrower lands beside it, as does any other label, since "both live" is
   * what a pair that is not a contradiction means. The label is often wrong, so
   * a misread must not retire a live rule unattended.
   */
  outcome: 'replace' | 'keep_old' | 'beside';
}

function outcomeFor(label: ConflictLabel): Decision['outcome'] {
  if (label === ConflictLabel.CONTRADICTS) return 'replace';
  if (label === ConflictLabel.DUPLICATE) return 'keep_old';
  return 'beside';
}

interface NewestWinsRunOptions {
  dryRun?: boolean;
  workspaceId?: string;
  /**
   * Also settle proposals held as
   * `reverses_rule` or `named_rule` when their author now clears the
   * workspace-person bar. Those rows cannot show whether a restricted client sent them, so only an operator who read the
   * dry run turns this on; the hourly run never does.
   */
  includeHeldReversals?: boolean;
}

export async function settleOpenConflictsNewestWins(
  opts: NewestWinsRunOptions = {}
): Promise<NewestWinsRunSummary> {
  const started = Date.now();
  const dryRun = opts.dryRun ?? false;
  const summary: NewestWinsRunSummary = {
    dryRun,
    scanned: 0,
    workspaces: 0,
    settled: 0,
    keptOld: 0,
    landedBeside: 0,
    leftForPerson: 0,
    skippedNotLive: 0,
    failed: 0,
    durationMs: 0,
  };
  const workspaces = new Set<string>();

  // No age filter and no backlog cutoff: those keep the nudge from mailing a
  // backlog, and settling one mails nobody. Paged by a stable cursor, oldest
  // first, so a chain of corrections settles in the order it was made and a
  // row this run cannot settle never keeps a later one from being reached.
  let cursor: string | undefined;
  for (;;) {
    const page = await prisma.atomConflict.findMany({
      where: {
        resolution: ConflictResolution.ROUTED,
        resolvedAt: null,
        ...(opts.workspaceId && { workspaceId: opts.workspaceId }),
      },
      orderBy: [{ detectedAt: 'asc' }, { id: 'asc' }],
      take: PAGE,
      ...(cursor && { cursor: { id: cursor }, skip: 1 }),
      select: { id: true, workspaceId: true },
    });
    if (page.length === 0) break;
    summary.scanned += page.length;

    const byWorkspace = new Map<string, string[]>();
    for (const row of page) {
      const ids = byWorkspace.get(row.workspaceId) ?? [];
      ids.push(row.id);
      byWorkspace.set(row.workspaceId, ids);
      workspaces.add(row.workspaceId);
    }
    for (const [workspaceId, ids] of byWorkspace) {
      try {
        await settleWorkspace(
          workspaceId,
          ids,
          dryRun,
          summary,
          opts.includeHeldReversals === true
        );
      } catch (error) {
        summary.failed++;
        logger.error('[conflict-newest-wins] workspace sweep failed', {
          workspaceId,
          error: error instanceof Error ? error.message : 'unknown',
        });
      }
    }

    cursor = page[page.length - 1]?.id;
    if (page.length < PAGE) break;
  }

  summary.workspaces = workspaces.size;
  summary.durationMs = Date.now() - started;
  return summary;
}

/**
 * Settle one pair the minute it is filed, the way a
 * capture settles its own: a person approved the newer rule, the classifier and
 * its subject check agree it reverses the old one, and the same bars as the
 * sweep decide whether it may take the old rule's place. Returns false when it may not, so
 * the caller tells a person. What the old rule said that the new one does not
 * stays live, and the receipt carries Restore. Runs the minute an approval or
 * a merged pull request files the pair.
 */
export async function settleFiledPair(
  workspaceId: string,
  conflictId: string
): Promise<boolean> {
  const [conflict] = await serviceRegistry
    .getRecommendationService()
    .listRoutedConflicts(workspaceId, { ids: [conflictId], limit: 1 });
  if (!conflict) return false;
  const incumbent = await readActiveIncumbent(prisma, workspaceId, {
    entityType: conflict.incumbent.entityType,
    id: conflict.incumbent.id,
  });
  if (!incumbent) return false;
  const gate = await admissionGate(workspaceId);
  const decision = await decide(workspaceId, conflict, incumbent, gate);
  if (decision?.outcome !== 'replace') return false;
  const settled = await settleNewestWins({
    workspaceId,
    userId: decision.authorId,
    conflictId,
    incumbent,
    newBody: conflict.challenger.body,
  });
  if (!settled) return false;
  return true;
}

async function settleWorkspace(
  workspaceId: string,
  ids: string[],
  dryRun: boolean,
  summary: NewestWinsRunSummary,
  includeHeldReversals: boolean
): Promise<void> {
  // The queue's own liveness filter, never a copy: what this settles is
  // exactly what /review shows. `limit` keeps its default `take` from cutting
  // the oldest rows.
  const live = await serviceRegistry
    .getRecommendationService()
    .listRoutedConflicts(workspaceId, { ids, limit: ids.length });
  summary.skippedNotLive += ids.length - live.length;
  if (live.length === 0) return;

  const gate = await admissionGate(workspaceId);
  const oldestFirst = [...live].sort(
    (a, b) => a.detectedAt.getTime() - b.detectedAt.getTime()
  );
  for (const conflict of oldestFirst) {
    try {
      await settleOne(
        workspaceId,
        conflict,
        gate,
        dryRun,
        summary,
        includeHeldReversals
      );
    } catch (error) {
      // A person or a capture settled it first (409), or the settle failed.
      // Either way it stays on /review, and the nudge tells its owner.
      summary.failed++;
      logger.warn('[conflict-newest-wins] conflict not settled', {
        workspaceId,
        conflictId: conflict.id,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }
}

async function settleOne(
  workspaceId: string,
  conflict: RoutedConflictDTO,
  gate: AdmissionGate,
  dryRun: boolean,
  summary: NewestWinsRunSummary,
  includeHeldReversals: boolean
): Promise<void> {
  // Re-read, not the DTO: a settle earlier in this run may have archived it.
  const incumbent = await readActiveIncumbent(prisma, workspaceId, {
    entityType: conflict.incumbent.entityType,
    id: conflict.incumbent.id,
  });
  if (!incumbent) {
    summary.skippedNotLive++;
    return;
  }
  const decision = await decide(
    workspaceId,
    conflict,
    incumbent,
    gate,
    includeHeldReversals
  );
  if (!decision) {
    summary.leftForPerson++;
    return;
  }
  if (decision.outcome === 'keep_old') {
    if (!dryRun) {
      await keepStandingRule({
        workspaceId,
        userId: decision.authorId,
        conflictId: conflict.id,
        incumbent,
      });
    }
    summary.keptOld++;
    return;
  }
  if (decision.outcome === 'beside') {
    if (!dryRun) {
      await landBeside({
        workspaceId,
        userId: decision.authorId,
        conflictId: conflict.id,
      });
    }
    summary.landedBeside++;
    return;
  }
  if (dryRun) {
    summary.settled++;
    return;
  }
  const settled = await settleNewestWins({
    workspaceId,
    userId: decision.authorId,
    conflictId: conflict.id,
    incumbent,
    newBody: conflict.challenger.body,
  });
  if (!settled) {
    summary.skippedNotLive++;
    return;
  }
  summary.settled++;
}

/**
 * What to do with the pair when its newer side may be settled unattended,
 * else null. A repeat (the sensor's DUPLICATE) keeps the standing rule; a
 * contradiction replaces it; a narrower rule lands beside it. The author is
 * who the record says settled it, as when their capture settles a pair the
 * minute it is made.
 */
async function decide(
  workspaceId: string,
  conflict: RoutedConflictDTO,
  incumbent: ConflictIncumbent,
  gate: AdmissionGate,
  includeHeldReversals = false
): Promise<Decision | null> {
  const { challenger } = conflict;
  if (challenger.createdAt < incumbent.createdAt) return null;
  const outcome = outcomeFor(conflict.label);

  // A supersession pair: both rules are live already, so nothing new goes
  // live and the older one stops being served. The workspace's own settings still
  // say whether a rule of this kind may be settled with nobody looking.
  if (challenger.kind === 'LANDED') {
    const rule = await prisma.convention.findFirst({
      where: { id: challenger.conventionId, workspaceId },
      select: { createdById: true, kind: true },
    });
    if (!rule?.createdById) return null;
    if (!gateLetsRulesIn(rule.kind, gate)) return null;
    return (await mayTakeItsPlace(
      rule.createdById,
      workspaceId,
      incumbent,
      outcome
    ))
      ? { authorId: rule.createdById, outcome }
      : null;
  }

  const proposal = await prisma.recommendation.findFirst({
    where: {
      id: challenger.recommendationId,
      workspaceId,
      status: RecommendationStatus.PENDING,
    },
    select: {
      type: true,
      body: true,
      sourceType: true,
      scopeLevel: true,
      spaceId: true,
      originatorId: true,
      holdReason: true,
    },
  });
  if (!proposal?.originatorId) return null;
  // The bar these were held on is re-asked below (`mayTakeItsPlace`).
  const reasked =
    includeHeldReversals &&
    (proposal.holdReason === 'reverses_rule' ||
      proposal.holdReason === 'named_rule')
      ? { ...proposal, holdReason: null }
      : proposal;
  if (!mayLandUnattended(reasked, incumbent, gate)) return null;
  return (await mayTakeItsPlace(
    proposal.originatorId,
    workspaceId,
    incumbent,
    outcome
  ))
    ? { authorId: proposal.originatorId, outcome }
    : null;
}

/**
 * Only a replacement takes the old rule's place, so a repeat and a rule
 * landing beside are not asked. It is held to the capture's burst limit, so
 * the sweep cannot settle a flood the capture would have held.
 */
async function mayTakeItsPlace(
  authorId: string,
  workspaceId: string,
  incumbent: ConflictIncumbent,
  outcome: Decision['outcome']
): Promise<boolean> {
  if (outcome !== 'replace') return true;
  return await newestWinsBudgetLeft(workspaceId, authorId);
}

/**
 * Would this proposal have gone live had it collided with nothing? The same
 * holds `captureLearning` applies, with the contradiction taken out.
 */
function mayLandUnattended(
  proposal: ChallengerProposal,
  incumbent: Pick<ConflictIncumbent, 'scopeLevel' | 'spaceId'>,
  gate: AdmissionGate
): boolean {
  if (!wouldLandAlone(proposal, gate)) return false;
  // The winner takes the old rule's place, at the old rule's reach (see
  // `ResolveRoutedConflictArgs.newestWins`), so a pair is left for a person
  // only when its two sides are in different Spaces. A proposal with no Space
  // (a chat capture, filed workspace-wide) takes a Space's rule's place at
  // that Space, never wider.
  return (
    incumbent.scopeLevel === ContextScopeLevel.WORKSPACE ||
    proposal.scopeLevel !== ContextScopeLevel.PROJECT ||
    proposal.spaceId === incumbent.spaceId
  );
}

/**
 * The holds that are about the proposal alone, with no pair in view: its
 * kind, what it stored as its reason, who sent it, what it says, and the
 * workspace's settings.
 */
function wouldLandAlone(
  proposal: ChallengerProposal,
  gate: AdmissionGate
): boolean {
  return whyItWaitsAlone(proposal, gate) === null;
}

/**
 * Why a proposal would still wait with no pair in view, or null when it would
 * go live. `not_a_rule` and `connector` are not reasons a person is told:
 * a skill never settles here, and a connector's text was let in or held at its
 * own inlet, on who wrote it, which is not re-asked from the row. The backlog
 * run (`held-capture-backlog.service.ts`) stores the rest as the row's reason.
 */
export function whyItWaitsAlone(
  proposal: ChallengerProposal,
  gate: AdmissionGate
): HoldReason | 'not_a_rule' | 'connector' | null {
  // A skill is not a rule.
  const kind = RULE_KIND[proposal.type];
  if (!kind) return 'not_a_rule';
  // What held the capture, as it stored it. The row alone cannot tell a
  // `harbor init` rule (a CHAT capture with no key) or a stored secret (kept
  // redacted), so the stored reason is what keeps either from going live.
  if (
    isHoldReason(proposal.holdReason) &&
    !mayNewestWinsSettle(proposal.holdReason)
  ) {
    return proposal.holdReason;
  }
  if (proposal.sourceType !== RecommendationSourceType.CHAT) return 'connector';
  // Risky content waits for a
  // person in every mode. A secret is stored redacted, so on a row with no
  // stored reason its marker is the only trace of one.
  if (proposal.body.includes(REDACTED)) return 'secret';
  const risky = findRiskyLearningContent(proposal.body);
  if (risky) return risky;
  return gateLetsRulesIn(kind, gate) ? null : 'manual';
}

/** The workspace mode and review policy, as the capture asks them of a rule. */
function gateLetsRulesIn(kind: LearningKind, gate: AdmissionGate): boolean {
  const tier = qualifyLearningTier({
    kind,
    contradictsLiveAtom: false,
    emergenceAuthorCount: 0,
    senderIsUnauthenticated: false,
    atomIsAgentDirective: false,
    quoteAuthorIsUnverified: false,
  });
  return (
    decideAutoInsert({
      tier,
      kind,
      contradictsLiveAtom: false,
      workspaceMode: gate.mode,
      reviewPolicy: gate.reviewPolicy,
      identityIsTrusted: true,
    }) === 'promote'
  );
}

/**
 * Read, never written. A dry run must leave the database as it found it,
 * and the governance service's `getOrCreateSettings` is an upsert: through
 * it, a dry run over the backlog would create a settings row for every
 * workspace it touched, and a run over a read-only connection would fail on
 * each one. A workspace with no row runs on the row's defaults, as it does
 * everywhere else.
 */
export async function admissionGate(
  workspaceId: string
): Promise<AdmissionGate> {
  const settings =
    (await prisma.workspaceAgentSettings.findUnique({
      where: { workspaceId },
      select: { kgAutoMode: true, reviewPolicy: true },
    })) ?? SETTINGS_ROW_DEFAULTS;
  return {
    mode: isKgAutoMode(settings.kgAutoMode)
      ? settings.kgAutoMode
      : MALFORMED_MODE_FALLBACK,
    reviewPolicy: parseReviewPolicy(settings.reviewPolicy),
  };
}
