import { ContextScopeLevel, ConventionStatus } from '@prisma/client';

import { visibleScopeArms } from '@/lib/authz/knowledge-scope';
import { conventionAtomKey, factAtomKey } from '@/lib/kg/atom-keys';
import {
  citedRecencyRank,
  describeLastServed,
  describeServingState,
  resolveServingState,
  type InstrumentWindow,
  type ServingState,
} from '@/lib/kg/serving-signal';
import { REVIEW_LANE_WINDOW_DAYS } from '@/lib/kg/unused-rule-policy';
import { computeFreshness } from '@/lib/knowledge-freshness';
import logger from '@/lib/utils/logger';

import { BaseService } from './base.service';
import {
  UnusedRuleRetirementService,
  type UnusedRulePlanRow,
} from './unused-rule-retirement.service';

// What is stale in a workspace: the queue behind the stale-rules page and the
// weekly digest.
//
// "Stale" surfaces three signals per owner so the digest is actionable:
//
//   1. PRUNING: a rule no agent has received in `REVIEW_LANE_WINDOW_DAYS`,
//      decided by `lib/kg/unused-rule-policy.ts`, the same predicate the
//      retirement sweep uses, asked at a shorter window. Either the rule is
//      irrelevant (archive it) or it is mis-scoped (the bound workspace or
//      space does not see it). A window, rather than "ever served", is what
//      lets the lane notice a rule falling out of use.
//
//   2. VERIFICATION: an atom past the re-verify cadence that is not
//      measurably unused. Applies to rules and memories, which share the
//      ownerId field.
//
//   3. StagedMemoryChunks within 7 days of TTL with `suggestedAt = null`
//      and `discardedAt = null`
//      sidebar - never approved, never explicitly dismissed, about to
//      auto-discard at the expiresAt boundary. Owner = the chunk's
//      recording user (`userId`), which is the only proxy for "who cared
//      about this proposal."
//
// `lastReviewedAt` acts as an opt-out: when the owner has
// touched the row in the last 30 days we treat it as actively stewarded
// and drop it from the digest. This is the only path for an owner to
// silence a stale-flagged row short of archiving it.
//
//
// Reading the queue is core, so the
// stale-rules page shows it in both editions. Mailing it weekly is the hosted
// `ContextStaleDigestService`, which extends this class.

const STALE_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const CHUNK_TTL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// The correctness-freshness cadence: active knowledge no human has confirmed
// is still true within the re-verify cadence, independent of usage, so a
// heavily-injected fact that has gone stale is flagged too (the dangerous case
// usage-decay misses).
//
// `createdAt < staleBefore` is a provable superset of both lanes, so
// `computeFreshness` - which the library chip and the trust score also read - is
// the single gate. One fewer place for the digest to disagree with the UI.
/** Bucket key for rows with no owner. Never mailable, always readable. */
const UNOWNED_BUCKET_ID = '';

// ─────────────────────────────────────────────────────────────────────────────
// The two queues are two predicates, split on the serving signal:
//
//   pruning      = `never_served` and older than 30 d   -> nobody serves this
//   verification = overdue and not `never_served`       -> nobody has confirmed this
//
// `not_measured` rows (see `lib/kg/serving-signal.ts`) land in verification and
// never in pruning. The cadence signal is independent of usage precisely so a
// heavily-used fact that has gone stale is still flagged.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Why an atom is in the digest:
 *   - `unused` - `never_served` (measurably) and older than 30 d.
 *   - `needs_reverify` - past the re-verify cadence and not measurably unused.
 */
type StaleReason = 'unused' | 'needs_reverify';

export interface StaleAtom {
  id: string;
  kind: 'CONVENTION' | 'FACT';
  title: string;
  scopeLevel: ContextScopeLevel;
  /**
   * The scope's TARGET, not just its level.
   *
   * A reader can be someone who manages the Space without being someone who manages the workspace, so a
   * surface that offers verbs on these rows needs the spaceId to know which
   * of the two it is looking at. `scopeLevel` alone can only answer *"is this
   * workspace-wide?"* and gating on that would have hidden Retire from
   * exactly the person who owns the rule. Mirrors `spaceIds[0]` per the
   * schema's own note; `null` on a WORKSPACE-scoped row.
   */
  spaceId: string | null;
  ageDays: number;
  lastReviewedAt: Date | null;
  reason: StaleReason;
  /** Three-valued, so no row carries a claim the data cannot back. */
  servingState: ServingState;
  /** Newest `cited = true` observation; the rank key. `null` = never cited. */
  lastCitedAt: Date | null;
  /** The sentence the surface is allowed to print for this row. */
  evidence: string;
}

interface ExpiringChunk {
  id: string;
  fileName: string;
  shortId: string | null;
  daysUntilExpiry: number;
}

export interface OwnerDigestBucket {
  ownerId: string;
  ownerEmail: string;
  ownerName: string | null;
  atoms: StaleAtom[];
  chunks: ExpiringChunk[];
}

export interface WorkspaceStaleSnapshot {
  workspaceId: string;
  workspaceName: string;
  owners: OwnerDigestBucket[];
  /**
   * When the instrument behind the pruning lane started watching this
   * workspace, or `null` if it never has. A surface that renders "nobody uses
   * this" without the date asks a human to trust a window they cannot see.
   *
   * This is `ServeTracking`'s `trackingSince`, the record the lane's verdict
   * rests on. `null` means the nightly roll-up has never reached this
   * workspace, which is also exactly when the pruning lane is empty.
   */
  instrumentSince: Date | null;
}

interface SnapshotOptions {
  /**
   * Ownership is a DELIVERY constraint, not a truth one. The digest
   * needs somebody to mail, so it requires an owner; the queue surface renders
   * to whoever opens it and must not inherit that filter - measured, `ownerId`
   * is unset on 47% of Fact rows, and an unowned rule is
   * if anything the more likely one to have gone stale.
   */
  requireOwner?: boolean;
  /**
   * Security: the Spaces the reader
   * reaches, from `visibleSpaceIds`. The queue surface passes it, and
   * then lists no rule filed in a Space the reader is not in. The digest
   * passes nothing: it mails each owner the rules they own.
   */
  readableSpaceIds?: string[];
}

/** The stale-rules queue of a workspace, read for the page and the digest. */
export class ContextStaleSnapshotService extends BaseService {
  /**
   * Instantiated directly rather than pulled from `serviceRegistry`, matching
   * `workspace-agent-settings.controller.ts`. It holds no state between calls
   * and the registry's string-keyed lookup buys nothing here.
   */
  private readonly retirement = new UnusedRuleRetirementService();

  async snapshotWorkspace(
    workspaceId: string,
    now: Date = new Date(),
    options: SnapshotOptions = {}
  ): Promise<WorkspaceStaleSnapshot | null> {
    const requireOwner = options.requireOwner ?? true;
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true, name: true },
    });
    if (!workspace) return null;

    const staleBefore = new Date(now.getTime() - STALE_AGE_MS);
    const chunkBoundary = new Date(now.getTime() + CHUNK_TTL_WINDOW_MS);

    // One candidate query per kind.
    //
    // `createdAt < staleBefore` is a superset of both lanes: the cadence
    // prefilter needs `(lastReviewedAt ?? createdAt)` older than 90 d,
    // `createdAt <= lastReviewedAt` always, and 90 d ago is before 30 d ago, so
    // every overdue row is also a 30-day-old row. The two lanes therefore
    // partition one set instead of intersecting two.
    const candidateWhere = {
      workspaceId,
      createdAt: { lt: staleBefore },
      ...(requireOwner ? { ownerId: { not: null as string | null } } : {}),
    };
    const inReach = (multiTarget: boolean) =>
      options.readableSpaceIds
        ? { OR: visibleScopeArms(options.readableSpaceIds, { multiTarget }) }
        : {};
    const candidateSelect = {
      id: true,
      scopeLevel: true,
      spaceId: true,
      createdAt: true,
      lastReviewedAt: true,
      ownerId: true,
      injectionCount: true,
      owner: { select: { email: true, name: true } },
    } as const;

    const [conventions, facts, chunks, observations] = await Promise.all([
      this.prisma.convention.findMany({
        where: {
          ...candidateWhere,
          ...inReach(true),
          status: ConventionStatus.ACTIVE,
        },
        select: { ...candidateSelect, body: true },
      }),
      this.prisma.fact.findMany({
        where: {
          ...candidateWhere,
          ...inReach(false),
          status: ConventionStatus.ACTIVE,
        },
        select: { ...candidateSelect, name: true },
      }),
      this.prisma.stagedMemoryChunk.findMany({
        where: {
          workspaceId,
          suggestedAt: null,
          discardedAt: null,
          expiresAt: { gt: now, lte: chunkBoundary },
          userId: { not: null },
        },
        select: {
          id: true,
          fileName: true,
          shortId: true,
          expiresAt: true,
          userId: true,
        },
      }),
      // The serving witness. Read whole for this workspace: it is the table
      // that decides whether "nobody serves this" may be said at all, so a
      // partial read would understate serving and over-fill the pruning lane.
      this.prisma.citationObservation.findMany({
        where: { workspaceId },
        select: { atomId: true, cited: true, occurredAt: true },
      }),
    ]);

    // The instrument's window and reach, derived from the same rows.
    let windowSince: Date | null = null;
    const servedAtomIds = new Set<string>();
    const lastCitedByAtom = new Map<string, Date>();
    for (const o of observations) {
      if (windowSince === null || o.occurredAt < windowSince) {
        windowSince = o.occurredAt;
      }
      servedAtomIds.add(o.atomId);
      if (!o.cited) continue;
      const prev = lastCitedByAtom.get(o.atomId);
      if (!prev || o.occurredAt > prev)
        lastCitedByAtom.set(o.atomId, o.occurredAt);
    }
    const instrument: InstrumentWindow = { since: windowSince };

    /**
     * The pruning lane's population, from the one predicate that owns "unused".
     *
     * `lib/kg/unused-rule-policy.ts`.
     *
     * Keyed `KIND:id` rather than by bare id, so ids from two tables can never
     * collide.
     */
    const prunablePlan = await this.retirement.planForWorkspace(
      workspaceId,
      REVIEW_LANE_WINDOW_DAYS,
      // `withLabels: false`: this snapshot asks the plan which rows are
      // prunable and reads `lastServedAt` off them, and renders every word of
      // the row from the atom it already holds. Nothing below touches
      // `.label`, and the default would pull every ACTIVE convention's full
      // body to build one. This method runs on a /review page load as well as
      // in the Monday job, so that is per request.
      { now, withLabels: false }
    );
    const prunableByKey: Map<string, UnusedRulePlanRow> = new Map(
      prunablePlan.eligible.map((r) => [`${r.kind}:${r.id}`, r])
    );
    const prunableKeys: ReadonlySet<string> = new Set(prunableByKey.keys());

    const bucketByOwner = new Map<string, OwnerDigestBucket>();
    const ensureBucket = (
      ownerId: string,
      owner: { email: string; name: string | null } | null
    ): OwnerDigestBucket => {
      const existing = bucketByOwner.get(ownerId);
      if (existing) return existing;
      const fresh: OwnerDigestBucket = {
        ownerId,
        ownerEmail: owner?.email ?? '',
        ownerName: owner?.name ?? null,
        atoms: [],
        chunks: [],
      };
      bucketByOwner.set(ownerId, fresh);
      return fresh;
    };

    // One pass, and the lane is decided by a predicate rather than by
    // arrival order. `placedAtomIds` is only an assertion: the predicates are
    // disjoint by construction, so a second visit to the same id means a defect,
    // and it must be visible rather than silently absorbed.
    const placedAtomIds = new Set<string>();
    const isOverdue = (lastReviewedAt: Date | null, createdAt: Date): boolean =>
      computeFreshness({ lastReviewedAt, createdAt }, now).state ===
      'needs_review';

    const classify = (row: {
      id: string;
      kind: StaleAtom['kind'];
      atomKey: string;
      title: string;
      scopeLevel: ContextScopeLevel;
      spaceId: string | null;
      createdAt: Date;
      lastReviewedAt: Date | null;
      injectionCount: number;
      ownerId: string | null;
      owner: { email: string; name: string | null } | null;
    }): void => {
      if (requireOwner && !row.ownerId) return;

      const servingState = resolveServingState(
        {
          createdAt: row.createdAt,
          injectionCount: row.injectionCount,
          hasObservation: servedAtomIds.has(row.atomKey),
        },
        instrument
      );
      const lastCitedAt = lastCitedByAtom.get(row.atomKey) ?? null;

      // The pruning lane reads the same predicate the retirement sweep reads, at
      // `REVIEW_LANE_WINDOW_DAYS` instead of the setting's 60/90/180, so a row in
      // this lane previews what the sweep would take if someone with manage rights turned the
      // setting on. An unmeasured workspace shows an empty lane, because the
      // predicate's `not-measured` verdict is not eligibility.
      const inPruning = prunableKeys.has(`${row.kind}:${row.id}`);
      // verification: unconfirmed for a cadence, and not measurably unused.
      // Independent of usage by design: the dangerous case is a
      // heavily-served fact that has quietly stopped being true.
      //
      // Guarded on `!inPruning` rather than on `servingState` so the two lanes
      // stay disjoint by construction. The overlap check below is an assertion.
      const inVerification =
        !inPruning && isOverdue(row.lastReviewedAt, row.createdAt);

      if (!inPruning && !inVerification) return;
      if (inPruning && inVerification) {
        // Unreachable by construction; loud rather than absorbed.
        logger.error('[stale-digest] lanes overlap: predicate defect', {
          workspaceId,
          atomId: row.id,
          servingState,
        });
        return;
      }
      if (placedAtomIds.has(row.id)) {
        logger.error('[stale-digest] atom placed twice', {
          workspaceId,
          atomId: row.id,
        });
        return;
      }
      placedAtomIds.add(row.id);

      // An unowned row (queue surface only - the digest filtered them out at the
      // query) collects in a bucket with no email, which the delivery filter
      // below then drops. Visible to a reader, never mailed to nobody.
      ensureBucket(row.ownerId ?? UNOWNED_BUCKET_ID, row.owner).atoms.push({
        id: row.id,
        kind: row.kind,
        title: row.title,
        scopeLevel: row.scopeLevel,
        spaceId: row.spaceId,
        ageDays: daysBetween(row.createdAt, now),
        lastReviewedAt: row.lastReviewedAt,
        reason: inPruning ? 'unused' : 'needs_reverify',
        servingState,
        lastCitedAt,
        // The two lanes now answer different questions, so they cite
        // different evidence. Pruning says when the rule was last SENT, which
        // is the fact its verdict rests on; verification keeps the serving
        // sentence, which is what makes "agents are relying on this" checkable.
        evidence: inPruning
          ? describeLastServed(
              prunableByKey.get(`${row.kind}:${row.id}`)?.lastServedAt ?? null,
              REVIEW_LANE_WINDOW_DAYS
            )
          : describeServingState(servingState, lastCitedAt),
      });
    };

    for (const c of conventions) {
      classify({
        ...c,
        kind: 'CONVENTION',
        atomKey: conventionAtomKey(c.id),
        title: c.body.slice(0, 120),
      });
    }
    for (const m of facts) {
      classify({
        ...m,
        kind: 'FACT',
        atomKey: factAtomKey(m.id),
        title: m.name,
      });
    }
    // StagedMemoryChunk.userId isn't a Prisma relation so we batch-load
    // the recording users up-front; without their email the bucket gets
    // dropped by the final filter below.
    const chunkUserIds = Array.from(
      new Set(chunks.map((ch) => ch.userId).filter((id): id is string => !!id))
    );
    const chunkUsers = chunkUserIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: chunkUserIds } },
          select: { id: true, email: true, name: true },
        })
      : [];
    const userById = new Map(chunkUsers.map((u) => [u.id, u]));

    for (const ch of chunks) {
      if (!ch.userId) continue;
      const user = userById.get(ch.userId) ?? null;
      const bucket = ensureBucket(ch.userId, user);
      bucket.chunks.push({
        id: ch.id,
        fileName: ch.fileName,
        shortId: ch.shortId,
        daysUntilExpiry: daysBetween(now, ch.expiresAt),
      });
    }

    // The rank, and it is the axis the competitor cannot reach: verification is
    // ordered by CITED-RECENTLY, so the rules asking for a human's attention are
    // the ones agents are demonstrably still using. Pruning is ordered oldest
    // first - for a rule nobody serves, age is the only thing left to say.
    for (const bucket of bucketByOwner.values()) {
      bucket.atoms.sort((a, b) => {
        if (a.reason !== b.reason)
          return a.reason === 'needs_reverify' ? -1 : 1;
        if (a.reason === 'needs_reverify') {
          return (
            citedRecencyRank(b.lastCitedAt) - citedRecencyRank(a.lastCitedAt)
          );
        }
        return b.ageDays - a.ageDays;
      });
    }

    // The email filter is a delivery filter and must be gated by the same
    // flag as the ownership query. Otherwise a reader who asks for rows the
    // digest cannot mail gets silence, which looks exactly like "there are none".
    const owners = Array.from(bucketByOwner.values()).filter(
      (b) =>
        (requireOwner ? Boolean(b.ownerEmail) : true) &&
        (b.atoms.length > 0 || b.chunks.length > 0)
    );

    return {
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      owners,
      instrumentSince: prunablePlan.trackingSince,
    };
  }
}

export function daysBetween(earlier: Date, later: Date): number {
  return Math.max(
    0,
    Math.floor((later.getTime() - earlier.getTime()) / (24 * 60 * 60 * 1000))
  );
}
