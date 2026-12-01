// Reads over conflicts: the routed list, telemetry, merge drafts and session corrections.

import {
  ConflictDecider,
  ConflictEntityType,
  ConflictResolution,
  ContextScopeLevel,
  ConventionStatus,
  Prisma,
  RecommendationStatus,
} from '@prisma/client';
import type { AtomConflict } from '@prisma/client';

import { visibleScopeArms } from '@/lib/authz/knowledge-scope';
import { readStoredEvidence } from '@/lib/kg/capture-evidence';
import {
  countReportingSessionsForKeys,
  REPORTING_SESSIONS_FLOOR,
  type ReportingSessionFootprint,
} from '@/lib/kg/injection-footprint';
import { draftMergedRule } from '@/lib/kg/merge-drafter';
import { workspacePii } from '@/lib/kg/workspace-people';
import { resolveWorkspaceUsageActor } from '@/lib/utils/usage-actor';
import { AppError } from '@/middleware/error-handler';

import {
  incumbentAtomKey,
  incumbentRefKey,
  isIncumbentEntityType,
  readActiveIncumbent,
  readActiveIncumbents,
  type IncumbentRef,
} from '../conflict-incumbent';
import {
  MAX_ROUTED_CONFLICTS,
  MAX_SESSION_CORRECTIONS,
  RUBBER_STAMP_MIN_SAMPLE,
  RUBBER_STAMP_ACCEPT_RATIO,
} from './helpers';
import { readableProposalArms } from './types';
import type {
  ListRoutedConflictsOptions,
  RuleVoice,
  RoutedConflictDTO,
  SessionCorrectionDTO,
  ConflictTelemetryClassDTO,
  ConflictTelemetryDTO,
} from './types';
import type { RecommendationService } from '../recommendation.service';

/**
 * The owner inbox read: the OPEN routed conflicts with both live bodies
 * resolved for the card, in batched queries. Both challenger shapes are
 * resolved (`kind` discriminates). Rows whose incumbent is not ACTIVE or whose
 * challenger is not live are filtered in memory, with no side effects.
 *
 * `opts` lets the staleness sweep reuse this liveness filter. The default
 * `take` keeps the newest `MAX_ROUTED_CONFLICTS` rows, so the sweep passes the
 * ids it selected by age plus a matching `limit` to keep its oldest rows.
 */
/**
 * For each proposal, the person whose session captured it and the words they
 * stated, in two queries for the whole page. The staged chunk is joined both
 * ways, as `proposal-review.service` does, because either end of that link
 * can be the one that exists. Also read by the guardrail suggestions, which
 * quote the words as evidence.
 */
export async function ruleVoices(
  this: RecommendationService,
  workspaceId: string,
  recommendationIds: Array<string | null>
): Promise<Map<string, RuleVoice>> {
  const ids = [
    ...new Set(recommendationIds.filter((id): id is string => id !== null)),
  ];
  if (ids.length === 0) return new Map();
  const recs = await this.prisma.recommendation.findMany({
    where: { id: { in: ids }, workspaceId },
    select: {
      id: true,
      sourceId: true,
      originator: { select: { name: true, email: true } },
    },
  });
  if (recs.length === 0) return new Map();
  const sourceIds = recs
    .map((r) => r.sourceId)
    .filter((id): id is string => id !== null);
  const chunks = await this.prisma.stagedMemoryChunk.findMany({
    where: {
      workspaceId,
      OR: [{ id: { in: sourceIds } }, { recommendationId: { in: ids } }],
    },
    select: { id: true, recommendationId: true, evidence: true },
  });
  const words = (evidence: Prisma.JsonValue): string | null =>
    readStoredEvidence(evidence)?.statedBy ?? null;
  const byChunkId = new Map(chunks.map((c) => [c.id, words(c.evidence)]));
  const byRecId = new Map(
    chunks
      .filter((c) => c.recommendationId)
      .map((c) => [c.recommendationId as string, words(c.evidence)])
  );
  return new Map(
    recs.map((r) => [
      r.id,
      {
        author: r.originator,
        statedBy:
          byRecId.get(r.id) ??
          (r.sourceId ? byChunkId.get(r.sourceId) : null) ??
          null,
      },
    ])
  );
}

export async function listRoutedConflicts(
  this: RecommendationService,
  workspaceId: string,
  opts?: ListRoutedConflictsOptions
): Promise<RoutedConflictDTO[]> {
  // An explicit EMPTY id set is "ask about nothing", not "ask about
  // everything". Answering it with a query would return the whole queue.
  if (opts?.ids && opts.ids.length === 0) return [];

  const readable = opts?.readableSpaceIds;
  const conflicts = await this.prisma.atomConflict.findMany({
    where: {
      workspaceId,
      resolution: ConflictResolution.ROUTED,
      resolvedAt: null,
      ...(opts?.ids ? { id: { in: opts.ids } } : {}),
      // The review queue's own predicate on the row: workspace-wide, or a
      // Space the reader reaches. It only narrows the page. The row carries
      // ONE side's scope (the challenger's on a supersession pair, the
      // incumbent's on an auto-path pair), so each side is filtered again
      // where its body is read, below.
      ...(readable !== undefined && {
        OR: [
          { scopeLevel: ContextScopeLevel.WORKSPACE },
          { spaceId: { in: readable } },
        ],
      }),
    },
    orderBy: { detectedAt: 'desc' },
    take: opts?.limit ?? MAX_ROUTED_CONFLICTS,
  });
  if (conflicts.length === 0) return [];

  // A rule or a fact; any other kind is dropped by the liveness filter below.
  const incumbentRefs: IncumbentRef[] = conflicts.flatMap((c) =>
    isIncumbentEntityType(c.entityType)
      ? [{ entityType: c.entityType, id: c.incumbentId }]
      : []
  );
  const challengerRecIds = [
    ...new Set(
      conflicts
        .map((c) => c.challengerRecommendationId)
        .filter((id): id is string => id !== null)
    ),
  ];
  // A LANDED challenger. `challengerId` is also set on a RESOLVED
  // auto-path row (the minted winner is stamped there), but this read only ever
  // sees still-ROUTED rows, where it is set by the supersession writer alone.
  const challengerConvIds = [
    ...new Set(
      conflicts
        .filter((c) => c.challengerRecommendationId === null)
        .map((c) => c.challengerId)
        .filter((id): id is string => id !== null)
    ),
  ];

  // The row's scope says nothing about the other side: a workspace rule that
  // contradicts a private Space's rule is filed at WORKSPACE. So each side is
  // read only where the reader reaches it, and a pair missing a side is
  // dropped by the liveness filter below.
  const readableRule = readable !== undefined && {
    OR: visibleScopeArms(readable, { multiTarget: true }),
  };
  const readableProposal = readable !== undefined && {
    OR: readableProposalArms(readable),
  };

  const [incumbentByRef, challengers, landedChallengers] = await Promise.all([
    readActiveIncumbents(this.prisma, {
      workspaceId,
      refs: incumbentRefs,
      ...(readable !== undefined && { readableSpaceIds: readable }),
    }),
    challengerRecIds.length
      ? this.prisma.recommendation.findMany({
          where: {
            id: { in: challengerRecIds },
            status: RecommendationStatus.PENDING,
            ...readableProposal,
          },
          select: {
            id: true,
            body: true,
            category: true,
            sourceType: true,
            provenance: true,
            createdAt: true,
          },
        })
      : [],
    challengerConvIds.length
      ? this.prisma.convention.findMany({
          // Still ACTIVE, for the same reason the incumbent must be: a pair
          // where one side already went away is not a decision anyone owes.
          where: {
            id: { in: challengerConvIds },
            status: ConventionStatus.ACTIVE,
            ...readableRule,
          },
          select: {
            id: true,
            body: true,
            category: true,
            createdAt: true,
            recommendationId: true,
            createdBy: { select: { name: true, email: true } },
          },
        })
      : [],
  ]);
  const incumbents = [...incumbentByRef.values()];
  const voices = await this.ruleVoices(workspaceId, [
    ...challengerRecIds,
    ...incumbents.map((c) => c.recommendationId),
    ...landedChallengers.map((c) => c.recommendationId),
  ]);
  // A rule written in by hand has no capture behind it: its writer is the
  // author and there are no spoken words.
  const conventionVoice = (c: {
    recommendationId: string | null;
    createdBy: { name: string | null; email: string };
  }): RuleVoice =>
    (c.recommendationId ? voices.get(c.recommendationId) : undefined) ?? {
      author: c.createdBy,
      statedBy: null,
    };

  const chById = new Map(challengers.map((r) => [r.id, r]));
  const landedById = new Map(landedChallengers.map((c) => [c.id, c]));

  const rows: RoutedConflictDTO[] = [];
  for (const c of conflicts) {
    const inc = isIncumbentEntityType(c.entityType)
      ? incumbentByRef.get(
          incumbentRefKey({ entityType: c.entityType, id: c.incumbentId })
        )
      : undefined;
    // Liveness filter: skip a conflict whose incumbent was archived, whose
    // proposal challenger is not PENDING, or whose landed challenger was
    // archived (stale or orphaned, not user-resolvable).
    if (!inc) continue;

    const rec = c.challengerRecommendationId
      ? chById.get(c.challengerRecommendationId)
      : undefined;
    const landed =
      c.challengerRecommendationId === null && c.challengerId
        ? landedById.get(c.challengerId)
        : undefined;
    if (!rec && !landed) continue;

    const challenger: RoutedConflictDTO['challenger'] = rec
      ? {
          kind: 'PROPOSAL',
          recommendationId: rec.id,
          body: rec.body,
          category: rec.category,
          sourceType: rec.sourceType,
          provenance: rec.provenance,
          createdAt: rec.createdAt,
          ...(voices.get(rec.id) ?? { author: null, statedBy: null }),
        }
      : {
          kind: 'LANDED',
          // Non-null by the `!rec && !landed` guard above.
          conventionId: landed!.id,
          body: landed!.body,
          category: landed!.category,
          // A landed rule's capture channel lives on its Recommendation, which
          // this read does not join, so the card's attribution falls back to
          // "an approved rule", which is the honest sentence for it anyway.
          sourceType: null,
          provenance: null,
          createdAt: landed!.createdAt,
          ...conventionVoice(landed!),
        };
    const basis = (c.basis ?? {}) as Record<string, unknown>;
    const substantiveVerdict =
      typeof basis.substantiveVerdict === 'string'
        ? basis.substantiveVerdict
        : null;
    rows.push({
      id: c.id,
      detectedAt: c.detectedAt,
      scopeLevel: c.scopeLevel,
      spaceId: c.spaceId,
      // Live PROJECTED impact filled in below - the stored count is 0 until the
      // conflict is actually resolved + propagated.
      reportingSessions: { state: 'unmeasured' },
      decidedBy: c.decidedBy,
      substantiveVerdict,
      label: c.label,
      detectorScore: c.score,
      incumbent: {
        id: inc.id,
        entityType: inc.entityType,
        body: inc.body,
        category: inc.category,
        ownerId: inc.ownerId,
        source: inc.source,
        createdAt: inc.createdAt,
        ...conventionVoice(inc),
      },
      challenger,
    });
  }

  // Live projected impact: how many reporting sessions will get a "corrected"
  // receipt if the incumbent is superseded. The stored `affectedSessionCount`
  // is only written after supersession, so it is 0 for a ROUTED row; this
  // counts `session_citations`. One query for the page, best-effort: a failed
  // count leaves every row `unmeasured`, never a zero.
  const liveIncumbentKeys = [
    ...new Set(rows.map((r) => incumbentAtomKey(r.incumbent))),
  ];
  const footprints = await countReportingSessionsForKeys(
    this.prisma,
    workspaceId,
    liveIncumbentKeys,
    REPORTING_SESSIONS_FLOOR
  ).catch(() => new Map<string, ReportingSessionFootprint>());
  for (const r of rows) {
    r.reportingSessions = footprints.get(incumbentAtomKey(r.incumbent)) ?? {
      state: 'unmeasured',
    };
  }
  return rows;
}

/**
 * Rubber-stamp telemetry. Reads the owner-resolved conflicts
 * (`decidedBy = OWNER`, set only by the resolve tx's Guard-A claim) and, per
 * `substantiveVerdict x scopeLevel` class, computes how often the owner picked
 * the ladder's merits winner versus overrode it. A near-100% accept ratio on a
 * real sample flags probable rubber-stamping. Measurement only.
 */
export async function getConflictTelemetry(
  this: RecommendationService,
  workspaceId: string
): Promise<ConflictTelemetryDTO> {
  const resolved = await this.prisma.atomConflict.findMany({
    where: { workspaceId, decidedBy: ConflictDecider.OWNER },
    select: { scopeLevel: true, basis: true },
  });

  type Bucket = {
    substantiveVerdict: string | null;
    scopeLevel: ContextScopeLevel;
    accepted: number;
    overridden: number;
    falseAlarms: number;
  };
  const byClass = new Map<string, Bucket>();

  for (const c of resolved) {
    const basis = (c.basis ?? {}) as Record<string, unknown>;
    // A pair Harbor settled by policy carries the OWNER claim like any
    // resolve, but no person chose anything; it says nothing about
    // rubber-stamping.
    if (basis.newestWins === true) continue;
    const ownerAction =
      typeof basis.ownerAction === 'string' ? basis.ownerAction : null;
    const substantiveVerdict =
      typeof basis.substantiveVerdict === 'string'
        ? basis.substantiveVerdict
        : null;
    const key = `${substantiveVerdict ?? 'UNKNOWN'}::${c.scopeLevel}`;
    const bucket: Bucket = byClass.get(key) ?? {
      substantiveVerdict,
      scopeLevel: c.scopeLevel,
      accepted: 0,
      overridden: 0,
      falseAlarms: 0,
    };
    if (ownerAction === 'KEEP_BOTH' || basis.falsePositive === true) {
      // The owner rejected the FLAG itself ("these don't conflict") - a detector
      // over-flag, not a vote on the ladder's winner. Track separately.
      bucket.falseAlarms += 1;
    } else if (
      (ownerAction === 'KEEP_CHALLENGER' &&
        substantiveVerdict === 'CHALLENGER_WINS') ||
      (ownerAction === 'KEEP_INCUMBENT' &&
        substantiveVerdict === 'INCUMBENT_WINS')
    ) {
      bucket.accepted += 1;
    } else {
      bucket.overridden += 1;
    }
    byClass.set(key, bucket);
  }

  const acceptRatioOf = (
    accepted: number,
    overridden: number
  ): number | null => {
    const decided = accepted + overridden;
    return decided > 0 ? accepted / decided : null;
  };

  const classes: ConflictTelemetryClassDTO[] = [...byClass.values()]
    .map((b) => {
      const decided = b.accepted + b.overridden;
      const acceptRatio = acceptRatioOf(b.accepted, b.overridden);
      return {
        substantiveVerdict: b.substantiveVerdict,
        scopeLevel: b.scopeLevel,
        resolved: b.accepted + b.overridden + b.falseAlarms,
        accepted: b.accepted,
        overridden: b.overridden,
        falseAlarms: b.falseAlarms,
        acceptRatio,
        rubberStampRisk:
          decided >= RUBBER_STAMP_MIN_SAMPLE &&
          acceptRatio !== null &&
          acceptRatio >= RUBBER_STAMP_ACCEPT_RATIO,
      };
    })
    .sort((a, b) => b.resolved - a.resolved);

  const totals = classes.reduce(
    (acc, c) => {
      acc.resolved += c.resolved;
      acc.accepted += c.accepted;
      acc.overridden += c.overridden;
      acc.falseAlarms += c.falseAlarms;
      return acc;
    },
    { resolved: 0, accepted: 0, overridden: 0, falseAlarms: 0 }
  );

  return {
    classes,
    totals: {
      ...totals,
      acceptRatio: acceptRatioOf(totals.accepted, totals.overridden),
    },
  };
}

/**
 * Fetch a single conflict for the controller's permission + entityType gate
 * (workspace-scoped). Returns null when absent / wrong tenant.
 */
export async function getConflictById(
  this: RecommendationService,
  conflictId: string,
  workspaceId: string
): Promise<AtomConflict | null> {
  return this.prisma.atomConflict.findFirst({
    where: { id: conflictId, workspaceId },
  });
}

/**
 * Draft the rule that would replace both sides of a conflict, for the owner to
 * read and edit. Writes nothing: the draft becomes a rule only if the owner
 * sends it back to `resolveRoutedConflict` as `MERGE`.
 *
 * It does not reject on the model's account: an unentitled workspace or a
 * failed call returns the two rules stitched with `fallback: true`. It does
 * reject when the question is wrong (no such conflict, wrong entity type, an
 * inactive rule).
 */
export async function draftConflictMerge(
  this: RecommendationService,
  args: {
    conflictId: string;
    workspaceId: string;
  }
): Promise<{ body: string; fallback: boolean }> {
  const { conflictId, workspaceId } = args;

  const conflict = await this.prisma.atomConflict.findFirst({
    where: { id: conflictId, workspaceId },
  });
  if (!conflict) throw new AppError('Conflict not found', 404);
  if (!isIncumbentEntityType(conflict.entityType)) {
    throw new AppError(
      `Cannot merge a ${conflict.entityType} conflict in this wave`,
      422
    );
  }

  const incumbent = await readActiveIncumbent(this.prisma, workspaceId, {
    entityType: conflict.entityType,
    id: conflict.incumbentId,
  });
  if (!incumbent) {
    throw new AppError('Current rule is no longer active', 409);
  }

  // The challenger is a landed Convention or a pending Recommendation: the
  // same two shapes the card renders, and the merge reads whichever it is.
  const challengerBody = conflict.challengerRecommendationId
    ? (
        await this.prisma.recommendation.findFirst({
          where: { id: conflict.challengerRecommendationId, workspaceId },
          select: { body: true },
        })
      )?.body
    : conflict.challengerId
      ? (
          await this.prisma.convention.findFirst({
            where: { id: conflict.challengerId, workspaceId },
            select: { body: true },
          })
        )?.body
      : undefined;
  if (!challengerBody) {
    throw new AppError('The other rule in this conflict is gone', 409);
  }

  // Metered for the cost ceiling, attributed to the workspace owner (the resolver is a
  // human but this is workspace-level spend, exactly as the detector's is).
  const actorUserId = await resolveWorkspaceUsageActor(workspaceId);
  return draftMergedRule({
    incumbentBody: incumbent.body,
    challengerBody,
    meter: actorUserId
      ? { workspaceId, userId: actorUserId, feature: 'conflict_merge' }
      : undefined,
    // Two rule bodies go out and the merged body comes back to be STORED, so
    // both halves of the round trip matter here: a person named in either
    // rule must be masked outbound and restored before the draft is saved.
    pii: await workspacePii(workspaceId),
  });
}

/**
 * The pull-based "a fact you used was corrected" read. Returns the unseen
 * corrections for a session and stamps `seenAt` so they surface once. The
 * receipt table stores only raw ids, so it joins to the Convention rows (or,
 * for a replaced fact, the Fact row) for the display text; the
 * superseded rule is archived but readable. Best-effort: the caller swallows
 * failures so a receipt read never fails the context build.
 *
 * `ownerUserId` makes it the session owner's read: the read is answered only
 * when that person's retrieval log holds the session, so a different person's key
 * that learns the id gets nothing.
 */
export async function readSessionContextCorrections(
  this: RecommendationService,
  args: {
    workspaceId: string;
    sessionId: string;
    ownerUserId?: string;
  }
): Promise<SessionCorrectionDTO[]> {
  const { workspaceId, sessionId, ownerUserId } = args;
  const unseen = await this.prisma.sessionContextCorrection.findMany({
    where: { workspaceId, sessionId, seenAt: null },
    orderBy: { createdAt: 'desc' },
    take: MAX_SESSION_CORRECTIONS,
    include: { conflict: { select: { entityType: true } } },
  });
  if (unseen.length === 0) return [];
  if (ownerUserId !== undefined) {
    const owned = await this.prisma.sessionRetrievalLog.findFirst({
      where: { workspaceId, userId: ownerUserId, sessionId },
      select: { id: true },
    });
    if (!owned) return [];
  }

  // The replaced side is a fact when its conflict
  // says so. The ids are raw, so each is read from its own table rather than
  // both from `Convention`. The winner can be a fact too since a memory wins
  // as a memory, and no row records which, so its id is
  // looked for in both: ids are cuids, so it is found in exactly one.
  const isFact = (c: (typeof unseen)[number]): boolean =>
    c.conflict.entityType === ConflictEntityType.FACT;
  const winnerIds = unseen
    .map((c) => c.winnerAtomId)
    .filter((id): id is string => id !== null);
  const conventionIds = [
    ...new Set([
      ...unseen.filter((c) => !isFact(c)).map((c) => c.supersededAtomId),
      ...winnerIds,
    ]),
  ];
  const factIds = [
    ...new Set([
      ...unseen.filter(isFact).map((c) => c.supersededAtomId),
      ...winnerIds,
    ]),
  ];
  const [conventions, facts] = await Promise.all([
    this.prisma.convention.findMany({
      where: { id: { in: conventionIds }, workspaceId },
      select: {
        id: true,
        body: true,
        autoProvisional: true,
        authorIdentityId: true,
      },
    }),
    factIds.length
      ? this.prisma.fact.findMany({
          where: { id: { in: factIds }, workspaceId },
          select: {
            id: true,
            content: true,
            autoProvisional: true,
            authorIdentityId: true,
          },
        })
      : [],
  ]);
  const bodyById = new Map(conventions.map((c) => [c.id, c.body]));
  const factById = new Map(facts.map((m) => [m.id, m.content]));
  const unreviewedIds = new Set(
    [...conventions, ...facts]
      .filter((row) => row.autoProvisional && row.authorIdentityId === null)
      .map((row) => row.id)
  );

  const rows: SessionCorrectionDTO[] = unseen.map((c) => ({
    id: c.id,
    conflictId: c.conflictId,
    supersededAtomId: c.supersededAtomId,
    supersededBody:
      (isFact(c)
        ? factById.get(c.supersededAtomId)
        : bodyById.get(c.supersededAtomId)) ?? null,
    winnerAtomId: c.winnerAtomId,
    winnerBody: c.winnerAtomId
      ? (bodyById.get(c.winnerAtomId) ?? factById.get(c.winnerAtomId) ?? null)
      : null,
    winnerUnreviewed:
      c.winnerAtomId !== null && unreviewedIds.has(c.winnerAtomId),
    createdAt: c.createdAt,
  }));

  // Stamp seen (idempotent: the `seenAt: null` predicate makes a concurrent
  // re-read a no-op for already-stamped rows).
  await this.prisma.sessionContextCorrection.updateMany({
    where: { id: { in: unseen.map((c) => c.id) }, seenAt: null },
    data: { seenAt: new Date() },
  });

  return rows;
}
