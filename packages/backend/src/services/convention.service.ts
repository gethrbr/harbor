import {
  ContextOutboxKind,
  ContextScopeLevel,
  Convention,
  ConventionCategory,
  ConventionSource,
  ConventionStatus,
  LearningKind,
  Prisma,
} from '@prisma/client';

import { visibleScopeArms } from '@/lib/authz/knowledge-scope';
import { scopeTouched } from '@/lib/authz/scope-targets';
import { AUTHOR_IDENTITY_SELECT } from '@/lib/kg/author-identity';
import type {
  KgLedgerCause,
  MachineArchiveCause,
} from '@/lib/kg/corpus-ledger';
import { restoreClearsPassedExpiry } from '@/lib/kg/horizon';
import { conventionStillUnusedWhere } from '@/lib/kg/unused-rule-guard';
import { restoreReviewStamp } from '@/lib/kg/unused-rule-policy';
import logger from '@/lib/utils/logger';
import {
  normalize,
  levenshteinSimilarity,
  withoutSharedTopic,
} from '@/lib/utils/string-similarity';
import { AppError } from '@/middleware/error-handler';

import { BaseService } from './base.service';
import { serviceRegistry } from './service-registry';

const SIMILARITY_THRESHOLD = 0.8;

interface ConventionScopeInput {
  scopeLevel?: ContextScopeLevel | null;
  spaceId?: string | null;
  spaceIds?: string[];
}

interface NormalizedConventionScope {
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
  spaceIds: string[];
}

/**
 * Canonicalize a convention's scope. `scopeLevel` is the coarse mode;
 * `spaceIds` is the source of truth for multi-target reach; the `spaceId`
 * column mirrors the first entry so existing readers (KG atom payload, the
 * drawer, `archiveContradicting`) keep working.
 *   - WORKSPACE: the array is empty. Reach does not come from a target list at
 *     this level, and writing one would make `scopeLevel` look derivable from
 *     the array when it is not.
 *   - PROJECT: the explicit array, falling back to `[spaceId]`.
 *
 * The two columns are only ever written together, through here. A row with
 * `spaceId` set and an empty `spaceIds` would match nothing under a `has`
 * query and be served to no one.
 */
export function normalizeConventionScope(
  input: ConventionScopeInput
): NormalizedConventionScope {
  const scopeLevel = input.scopeLevel ?? ContextScopeLevel.WORKSPACE;

  if (scopeLevel !== ContextScopeLevel.PROJECT) {
    return { scopeLevel, spaceId: null, spaceIds: [] };
  }

  const spaceIds = Array.from(
    new Set(
      (input.spaceIds ?? (input.spaceId ? [input.spaceId] : [])).filter(Boolean)
    )
  );

  return { scopeLevel, spaceIds, spaceId: spaceIds[0] ?? null };
}

export interface ConventionFilters {
  status?: ConventionStatus;
  category?: ConventionCategory;
  source?: ConventionSource;
  spaceId?: string;
  scopeLevel?: ContextScopeLevel;
  // Narrows the inbox to one uploaded document, which is
  // the preview-before-commit that Bootstrap was standing in for. The column has
  // always been written (`knowledge-source.service.ts` copies it onto every rule
  // it extracts); nothing ever read it back.
  sourceId?: string;
  /**
   * The Spaces this caller may read, from
   * `lib/authz/knowledge-scope.visibleSpaceIds`.
   *
   * **`undefined` means unfiltered, and each USER-FACING caller must set
   * it.** Same contract, and the same reason, as
   * `RecommendationFilters.readableSpaceIds`: the permissive default exists
   * only for internal callers that have no principal to filter against
   * (`context-overview`'s space bands, which are already narrowed to one Space
   * by a gated route).
   *
   * An empty array is not `undefined` - it means "reaches no Space" and
   * correctly hides every PROJECT-scoped row. Do not collapse the two with
   * `?.length`.
   */
  readableSpaceIds?: string[];
}

export interface CreateConventionInput {
  body: string;
  category: ConventionCategory;
  workspaceId: string;
  createdById: string;
  spaceId?: string | null;
  // The multi-target list. Callers that
  // still pass a single `spaceId` are unchanged: `normalizeConventionScope`
  // widens it to a one-element array, which is the pre-slice behaviour exactly.
  spaceIds?: string[];
  scopeLevel?: ContextScopeLevel;
  source?: ConventionSource;
  status?: ConventionStatus;
  context?: string | null;
  agentRole?: string | null;
  // Convention.kind is non-null going forward. Callers that
  // know the originating capture kind (PATTERN/GOTCHA/PREFERENCE) should
  // pass it explicitly; manual/extraction paths default to CONVENTION.
  kind?: LearningKind;
  // Soft stewardship pointer; defaults to createdById at the
  // service layer if the caller doesn't pass one so newly-created atoms are
  // never unowned by accident.
  ownerId?: string | null;
  // Always-on directive - force-inject in scope on every session, bypassing
  // the relevance floor. Defaults false (a plain learned convention).
  alwaysInject?: boolean;
}

export interface UpdateConventionInput {
  body?: string;
  category?: ConventionCategory;
  status?: ConventionStatus;
  spaceId?: string | null;
  // See CreateConventionInput. Absent leaves the stored set alone;
  // present (or a `spaceId`/`scopeLevel` change) re-normalizes BOTH columns
  // together, because a write that moved one and not the other is precisely the
  // two-answers-for-one-question state this slice exists to remove.
  spaceIds?: string[];
  scopeLevel?: ContextScopeLevel;
  // Owner reassignment + manual "I reviewed this" stamp.
  // The audit-log OWNER_CHANGE row is appended by the controller, not by
  // this service (keeps the service ignorant of actorId).
  ownerId?: string | null;
  lastReviewedAt?: Date | null;
  // Toggle a rule's always-on marker (pin/unpin).
  alwaysInject?: boolean;
  // The rule's end date from the drawer; `null` clears it. The daily
  // expiry sweep reads the column, so nothing else has to hear about it.
  expiresAt?: Date | null;
}

export interface ConventionStats {
  total: number;
  active: number;
  draft: number;
  archived: number;
  totalInjections: number;
  byCategory: Record<string, number>;
  bySource: Record<string, number>;
}

const CONVENTION_INCLUDE = {
  createdBy: {
    select: { id: true, name: true, email: true, avatar: true },
  },
  // WHOSE knowledge this is, which is a
  // different question from `createdBy` ("who caused this row to exist": the
  // approver on the human path, the integration owner on an unattended insert).
  // Null for every hand-written rule, which is most of them.
  authorIdentity: { select: AUTHOR_IDENTITY_SELECT },
  // Owner is rendered next to createdBy in the drawer + library
  // column; same select shape so the FE can swap between them with no
  // type-narrowing churn.
  owner: {
    select: { id: true, name: true, email: true, avatar: true },
  },
  space: {
    select: { id: true, name: true },
  },
  // The originating recommendation drives auto-added provenance on the list:
  // `uniqueUserCount` is how many distinct people independently recorded an
  // emergence rule ("rediscovered by N"), and `capturedBy` distinguishes an
  // emergence promotion from a single-author one. `sourceType` (with
  // `capturedBy`'s `<source>-connector`) names the rule's origin for the
  // Source menu.
  recommendation: {
    select: { uniqueUserCount: true, capturedBy: true, sourceType: true },
  },
  // Provenance: the document this rule was read out of, for the review receipt
  // beside the verbatim quote in `context`.
  //
  // Name and fileName: `name` is user-editable and defaults to the filename
  // minus its extension, so a renamed source ("Q3 plan") and the file that
  // produced it ("plan-memo-final-v4.pdf") are different facts, and the row
  // wants the first with the second available underneath.
  knowledgeSource: {
    select: { id: true, name: true, fileName: true },
  },
} satisfies Prisma.ConventionInclude;

export type ConventionWithRelations = Prisma.ConventionGetPayload<{
  include: typeof CONVENTION_INCLUDE;
}>;

export class ConventionService extends BaseService {
  /**
   * The one `where` behind both `list` and `count`.
   *
   * The space home shows a count beside the rows it
   * counts, and the lesson is that a count which disagrees with the
   * page it points at is worse than no count. Sharing the predicate is how that
   * is made structural rather than a promise: `count()` cannot drift from
   * `list()` because there is nothing to drift from.
   *
   * K-R11 lives here. The privacy exclusion is part of the shared predicate
   * precisely so a new caller cannot get a list or a count without it.
   */
  private buildListWhere(
    workspaceId: string,
    filters?: ConventionFilters
  ): Prisma.ConventionWhereInput {
    return {
      workspaceId,
      ...(filters?.status && { status: filters.status }),
      ...(filters?.category && { category: filters.category }),
      ...(filters?.source && { source: filters.source }),
      ...(filters?.spaceId && { spaceId: filters.spaceId }),
      ...(filters?.scopeLevel && { scopeLevel: filters.scopeLevel }),
      ...(filters?.sourceId && { sourceId: filters.sourceId }),
      // Space isolation on the Rules library: a person lists only the rules filed
      // in Spaces they can read, body included.
      //
      // In `buildListWhere` rather than in `list`, so `count` is filtered by
      // construction. A count and the rows it points at cannot drift, and an
      // unfiltered count beside a filtered list would leak the shape of what it
      // hid.
      //
      // If this `where` ever grows a second disjunction, both must move into an
      // `AND`: two `OR` keys on one object literal silently overwrite each other
      // and would drop the isolation arm. This object has no other `OR` today,
      // which is the only reason the flat form is safe.
      ...(filters?.readableSpaceIds !== undefined && {
        OR: visibleScopeArms(filters.readableSpaceIds, {
          multiTarget: true,
        }),
      }),
    };
  }

  async list(
    workspaceId: string,
    filters?: ConventionFilters
  ): Promise<ConventionWithRelations[]> {
    return this.prisma.convention.findMany({
      where: this.buildListWhere(workspaceId, filters),
      include: CONVENTION_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
  }

  /** Same predicate as {@link list}, counted rather than fetched. */
  async count(
    workspaceId: string,
    filters?: ConventionFilters
  ): Promise<number> {
    return this.prisma.convention.count({
      where: this.buildListWhere(workspaceId, filters),
    });
  }

  async getById(
    id: string,
    workspaceId: string
  ): Promise<ConventionWithRelations> {
    const convention = await this.prisma.convention.findFirst({
      where: { id, workspaceId },
      include: CONVENTION_INCLUDE,
    });

    if (!convention) {
      throw new AppError('Convention not found', 404);
    }

    return convention;
  }

  /**
   * Always-on rules for the /context/always-on page: every active always-on
   * directive in the workspace. Every always-on rule is a workspace rule, so the list
   * is the same for everyone.
   */
  async listAlwaysOn(
    workspaceId: string,
    readableSpaceIds?: string[]
  ): Promise<ConventionWithRelations[]> {
    return this.prisma.convention.findMany({
      where: {
        workspaceId,
        status: ConventionStatus.ACTIVE,
        alwaysInject: true,
        // An always-on rule can be PROJECT-scoped, and this
        // list was the one rules surface `buildListWhere` does not serve: the
        // Rules library filters `alwaysInject` OUT (they have their own page),
        // so isolating `list` and leaving this alone would have left the same
        // bodies readable one route over.
        ...(readableSpaceIds !== undefined && {
          OR: visibleScopeArms(readableSpaceIds, { multiTarget: true }),
        }),
      },
      include: CONVENTION_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
  }

  /** Fetch a single always-on rule for edit/delete. */
  async getAlwaysOnById(
    id: string,
    workspaceId: string
  ): Promise<ConventionWithRelations> {
    const rule = await this.prisma.convention.findFirst({
      where: {
        id,
        workspaceId,
        alwaysInject: true,
      },
      include: CONVENTION_INCLUDE,
    });

    if (!rule) {
      throw new AppError('Always-on rule not found', 404);
    }

    return rule;
  }

  async create(input: CreateConventionInput): Promise<ConventionWithRelations> {
    const scope = normalizeConventionScope(input);
    const convention = await this.prisma.convention.create({
      data: {
        body: input.body,
        category: input.category,
        kind: input.kind ?? LearningKind.CONVENTION,
        source: input.source ?? ConventionSource.MANUAL,
        status: input.status ?? ConventionStatus.ACTIVE,
        context: input.context ?? null,
        scopeLevel: scope.scopeLevel,
        workspaceId: input.workspaceId,
        spaceId: scope.spaceId,
        spaceIds: scope.spaceIds,
        createdById: input.createdById,
        // Default owner to the creator so new rows are never
        // unowned at the moment of birth; callers can override via input
        // (rows created by a different person can land already-assigned to a different
        // steward).
        ownerId: input.ownerId ?? input.createdById,
        agentRole: input.agentRole ?? null,
        alwaysInject: input.alwaysInject ?? false,
      },
      include: CONVENTION_INCLUDE,
    });

    if (convention.status === ConventionStatus.ACTIVE) {
      this.fireKgHook(convention, 'upsert');
    }

    return convention;
  }

  /**
   * The scope half of an update, or `{}` when the caller touched no
   * scope field. Returns both columns or neither: a write that moved one and not
   * the other would leave two answers to one question.
   *
   * The legacy fallback is load-bearing. A row written before the column
   * existed has `spaceIds = {}` and `spaceId` set, so an update that only
   * flips `alwaysInject`… does not come through here at all (no scope field
   * touched, `{}` returned, the row is left alone). But an update that changes
   * `scopeLevel` alone must not read the empty array as "targets nothing": it
   * falls back to the mirror column, exactly as `normalizeConventionScope` does.
   */
  private rescopeData(
    existing: Pick<Convention, 'scopeLevel' | 'spaceId' | 'spaceIds'>,
    data: UpdateConventionInput
  ): Partial<NormalizedConventionScope> {
    /**
     * `scopeTouched`, not a fourth copy of it.
     *
     * This predicate and `rule-write.service.ts`'s permission check must
     * agree exactly: the check asks "does the caller hold the destination" only
     * when this asks "is there a destination". Two spellings of one question is
     * the shape that let a body carrying only `spaceId` skip the check while
     * this applied the move regardless.
     */
    if (!scopeTouched(data)) return {};

    // An explicit single-target write REPLACES the set - "set spaceId to X" has
    // no other honest reading - and only an untouched scope inherits the stored
    // targets.
    const targets =
      data.spaceIds ??
      (data.spaceId !== undefined
        ? data.spaceId
          ? [data.spaceId]
          : []
        : existing.spaceIds.length > 0
          ? existing.spaceIds
          : undefined);

    return normalizeConventionScope({
      scopeLevel: data.scopeLevel ?? existing.scopeLevel,
      spaceId: data.spaceId !== undefined ? data.spaceId : existing.spaceId,
      spaceIds: targets,
    });
  }

  async update(
    id: string,
    workspaceId: string,
    data: UpdateConventionInput,
    // `recommendation.service` owns the outbox enqueue for atomic
    // KG side-effects on approval; passing `skipKgHook: true` from there
    // avoids a double-upsert from this service's fire-and-forget hook.
    options?: { skipKgHook?: boolean }
  ): Promise<ConventionWithRelations> {
    const existing = await this.prisma.convention.findFirst({
      where: { id, workspaceId },
    });

    if (!existing) {
      throw new AppError('Convention not found', 404);
    }

    const becomingActive =
      data.status === ConventionStatus.ACTIVE &&
      existing.status !== ConventionStatus.ACTIVE;

    const wasActive = existing.status === ConventionStatus.ACTIVE;

    const updated = await this.prisma.convention.update({
      where: { id },
      data: {
        ...data,
        ...this.rescopeData(existing, data),
        ...restoreReviewStamp(becomingActive, data.lastReviewedAt),
        ...restoreClearsPassedExpiry(
          becomingActive,
          existing.expiresAt,
          data.expiresAt
        ),
      },
      include: CONVENTION_INCLUDE,
    });

    if (becomingActive) {
      await this.archiveContradicting(
        updated.id,
        updated.body,
        workspaceId,
        updated.category,
        updated.scopeLevel,
        updated.spaceId
      );
    }

    if (options?.skipKgHook) {
      return updated;
    }

    if (updated.status === ConventionStatus.ACTIVE) {
      const contentChanged =
        wasActive &&
        (data.body !== undefined ||
          data.category !== undefined ||
          data.scopeLevel !== undefined ||
          data.spaceId !== undefined ||
          // Widening a rule's targets changes what every repo in the
          // new Spaces receives. Omitting it here would leave the manifest tagged
          // for the old set until the next reconcile drift-heal.
          data.spaceIds !== undefined ||
          data.alwaysInject !== undefined);
      if (becomingActive || contentChanged) {
        this.fireKgHook(updated, 'upsert');
      }
    } else if (wasActive) {
      // An explicit status change on the API - a person moved this rule out of
      // ACTIVE. (The expiry sweep goes through `archive`, which reads its cause
      // off the row.)
      this.fireKgHook(updated, 'revoke', 'human');
    }

    return updated;
  }

  async archive(
    id: string,
    workspaceId: string,
    machineCause?: MachineArchiveCause
  ): Promise<ConventionWithRelations> {
    const existing = await this.prisma.convention.findFirst({
      where: { id, workspaceId },
    });

    if (!existing) {
      throw new AppError('Convention not found', 404);
    }

    // ACTIVE -> ARCHIVED is claimed in the WHERE, so two archives at once (a
    // person and the expiry sweep) fire ONE revoke with one cause, not two.
    const wasActive =
      existing.status === ConventionStatus.ACTIVE &&
      (
        await this.prisma.convention.updateMany({
          where: { id, status: ConventionStatus.ACTIVE },
          data: { status: ConventionStatus.ARCHIVED },
        })
      ).count === 1;

    const archived = wasActive
      ? await this.prisma.convention.findUniqueOrThrow({
          where: { id },
          include: CONVENTION_INCLUDE,
        })
      : await this.prisma.convention.update({
          where: { id },
          data: { status: ConventionStatus.ARCHIVED },
          include: CONVENTION_INCLUDE,
        });

    if (wasActive) {
      // The ledger cause is derived from the row, not from the caller: "the
      // rule's `expiresAt` has passed" is a date its author set, a fact.
      // `archive()` has two kinds of caller, a person on the API and machine
      // sweeps such as the daily connector-expiry job, and a free `cause`
      // parameter would let a machine caller label its act as a person's by
      // forgetting to pass one. `MachineArchiveCause` cannot express `'human'`,
      // so that failure is unrepresentable. Row-derived evidence wins for
      // everyone else.
      this.fireKgHook(
        archived,
        'revoke',
        machineCause ??
          (existing.expiresAt && existing.expiresAt.getTime() <= Date.now()
            ? 'expiry'
            : 'human')
      );
    }

    return archived;
  }

  /**
   * A machine's archive, but only if the row is still
   * active and still matches what the machine judged.
   *
   * The expiry sweep and the deleted-path pass both read their rows first and
   * archive later. A person extending the horizon, or rewording the rule so it
   * stops naming the deleted path, in between would be overwritten by plain
   * `archive()`. `guard` carries the predicate the caller selected on, and it
   * lives in the WHERE (see `archiveIfStillUnused` for why a re-read is not
   * enough).
   *
   * @returns the archived row, or `null` when the guard fails.
   */
  async archiveIfStillActive(
    id: string,
    workspaceId: string,
    guard: Prisma.ConventionWhereInput,
    cause: MachineArchiveCause
  ): Promise<ConventionWithRelations | null> {
    const claimed = await this.prisma.convention.updateMany({
      where: { ...guard, id, workspaceId, status: ConventionStatus.ACTIVE },
      data: { status: ConventionStatus.ARCHIVED },
    });
    if (claimed.count === 0) return null;

    const archived = await this.prisma.convention.findUniqueOrThrow({
      where: { id },
      include: CONVENTION_INCLUDE,
    });
    this.fireKgHook(archived, 'revoke', cause);
    return archived;
  }

  /**
   * Archive, but only if the row still says what the plan said it said. One
   * archive path and the conditional write, in one method.
   *
   * The weekly sweep reads every active rule, classifies them, sorts them
   * silent-longest-first and then archives them one at a time. In between, any
   * row can be received by an agent (a serve writes `lastServedAt`), confirmed
   * with "still true" on `/review` or restored (`lastReviewedAt`), or pinned
   * always-on. Each is a person or an agent saying "keep this", and a
   * snapshot-driven archive would overwrite all three.
   *
   * The guard is the write, not a re-read before it: re-reading and then
   * updating has the same race, so the predicate has to be in the `WHERE`. It
   * is the same conditional write provisional decay uses
   * (`runProvisionalDecayForWorkspace`), and it fails the only safe way: `null`,
   * which the sweep counts as `held` rather than treating as an error.
   *
   * The guard re-checks only what can change. `createdAt` cannot, and the two
   * exemptions that are joins rather than columns (a guardrail citing this rule,
   * a Space that went quiet) are re-derived by the plan on the next run. What
   * matters is that every column a human can touch to say "keep it" is here.
   *
   * @param cutoff `now - days`. A sign of life at or after it spares the rule.
   * @returns the archived row, or `null` when the guard fails.
   */
  async archiveIfStillUnused(
    id: string,
    workspaceId: string,
    cutoff: Date,
    now: Date,
    exemptKinds: readonly LearningKind[] = []
  ): Promise<ConventionWithRelations | null> {
    const claimed = await this.prisma.convention.updateMany({
      // Named and shared with the real-Postgres proof, because a nested
      // OR-inside-AND that matches every row would mock green. See the module.
      where: conventionStillUnusedWhere(
        id,
        workspaceId,
        cutoff,
        now,
        exemptKinds
      ),
      data: { status: ConventionStatus.ARCHIVED },
    });
    if (claimed.count === 0) return null;

    const archived = await this.prisma.convention.findUniqueOrThrow({
      where: { id },
      include: CONVENTION_INCLUDE,
    });

    // The SAME hook a person's archive fires, carrying a cause the type
    // cannot express as `'human'`. Manifest revoke, ledger row and outbox all
    // run exactly as they do for a human archive, which is what makes Restore
    // in `/context/knowledge` the way back at no extra cost.
    this.fireKgHook(archived, 'revoke', 'unused');

    return archived;
  }

  /**
   * A person marks a live agent rule
   * reviewed. Clears `autoProvisional`, the state its "not yet reviewed" label
   * and its provisional weight both read, and stamps `lastReviewedAt`.
   *
   * The predicate is in the WHERE, like `graduateConventionAtom`'s, so a
   * rule that graduated or was archived a moment earlier is a 0-row no-op
   * rather than a write over a newer state. The re-upsert carries the row's
   * `autoProvisional`, which is how the atom's line loses the label.
   *
   * @returns the reviewed row, or `null` when it was not waiting for review.
   */
  async markReviewed(
    id: string,
    workspaceId: string
  ): Promise<ConventionWithRelations | null> {
    const claimed = await this.prisma.convention.updateMany({
      where: {
        id,
        workspaceId,
        status: ConventionStatus.ACTIVE,
        autoProvisional: true,
      },
      data: { autoProvisional: false, lastReviewedAt: new Date() },
    });
    if (claimed.count === 0) return null;

    const reviewed = await this.prisma.convention.findUniqueOrThrow({
      where: { id },
      include: CONVENTION_INCLUDE,
    });
    this.fireKgHook(reviewed, 'upsert');
    return reviewed;
  }

  /**
   * Security: `getActiveForMCP` and
   * `getActiveForContext` were here. Their one caller was
   * `GET /mcp-proxy/memories-for-sync`, removed for serving every Space's
   * rules to anyone in the workspace. `getActiveForMCP` read the whole workspace with no
   * Space filter, and both bumped `injectionCount` on every row they returned.
   */

  async bulkUpdateStatus(
    workspaceId: string,
    ids: string[],
    status: ConventionStatus
  ): Promise<number> {
    const previouslyActive = await this.prisma.convention.findMany({
      where: { id: { in: ids }, workspaceId, status: ConventionStatus.ACTIVE },
      select: { id: true },
    });
    const wasActiveSet = new Set(previouslyActive.map((c) => c.id));

    const result = await this.prisma.convention.updateMany({
      where: { id: { in: ids }, workspaceId },
      data: { status },
    });

    if (status === ConventionStatus.ACTIVE) {
      // The bulk bar is a restore
      // too, and a person who restores ten rules has reviewed ten rules. This
      // is a SECOND statement rather than a field on the updateMany above
      // because that one matches every id, including the already-ACTIVE rows
      // the sweep above deliberately skips: stamping those would hand a free
      // window to rules nobody touched.
      const restoredIds = ids.filter((id) => !wasActiveSet.has(id));
      if (restoredIds.length > 0) {
        await this.prisma.convention.updateMany({
          where: { id: { in: restoredIds }, workspaceId },
          data: { lastReviewedAt: new Date() },
        });
        // A restore outlives a passed date (`restoreClearsPassedExpiry`).
        await this.prisma.convention.updateMany({
          where: {
            id: { in: restoredIds },
            workspaceId,
            expiresAt: { lte: new Date() },
          },
          data: { expiresAt: null },
        });
      }

      /**
       * Only the rows that actually transitioned, which is what `update()` does.
       *
       * `archiveContradicting` archives other rules (at or above
       * `SIMILARITY_THRESHOLD` Levenshtein, same category and scope).
       * `/knowledge` defaults to `status=ACTIVE`, so rows its bulk bar selects are
       * already active, and running the sweep on them would silently retire rules
       * on the way through. Two selected near-duplicates could archive each
       * other. Each sweep is also a full `findMany` plus Levenshtein over the
       * category, so activating rows that are already active is skipped.
       *
       * `wasActiveSet` is computed above and used only by the ARCHIVED branch
       * below.
       *
       * The surviving sweep stays sequential. Two rules activated in the same
       * batch can be near-duplicates of each other; running their sweeps
       * concurrently lets each see the other as ACTIVE and archive it.
       */
      const activated = await this.prisma.convention.findMany({
        where: { id: { in: ids }, workspaceId },
      });
      for (const conv of activated) {
        if (wasActiveSet.has(conv.id)) continue;
        await this.archiveContradicting(
          conv.id,
          conv.body,
          workspaceId,
          conv.category,
          conv.scopeLevel,
          conv.spaceId
        );
        this.fireKgHook(conv, 'upsert');
      }
    } else if (status === ConventionStatus.ARCHIVED) {
      const archived = await this.prisma.convention.findMany({
        where: { id: { in: ids }, workspaceId },
      });
      for (const conv of archived) {
        if (wasActiveSet.has(conv.id)) {
          // A bulk archive from a surface: a person, N rules at once.
          this.fireKgHook(conv, 'revoke', 'human');
        }
      }
    }

    return result.count;
  }

  // Bulk re-scope. The caller passes a pre-resolved
  // {scopeLevel, spaceId} pair (controller validated scope+fk
  // coherence via the bulkConventionRescopeSchema superRefine + the
  // normalizeBulkRescope helper). updateMany sets the new scope on every
  // matched row in one statement; ACTIVE rows fire a KG upsert so the
  // manifest re-routes by the new scope. Counter-equivalence: a no-op
  // re-scope (target equals source) is a NOP at the DB level but still
  // upserts the atom - cheap, idempotent on the KG side, and keeps the
  // implementation simple. The controller filters per-row actual-transition
  // before emitting RESCOPE audit rows so a no-op call doesn't pollute the
  // History tab.
  async bulkRescope(
    workspaceId: string,
    ids: string[],
    // `spaceIds` is optional: a caller passing only the single pair
    // re-scopes to a one-element set, which is what it means.
    scope: {
      scopeLevel: ContextScopeLevel;
      spaceId?: string | null;
      spaceIds?: string[];
    }
  ): Promise<number> {
    const normalized = normalizeConventionScope(scope);
    const result = await this.prisma.convention.updateMany({
      where: { id: { in: ids }, workspaceId },
      data: {
        scopeLevel: normalized.scopeLevel,
        spaceId: normalized.spaceId,
        spaceIds: normalized.spaceIds,
      },
    });

    if (result.count > 0) {
      const activated = await this.prisma.convention.findMany({
        where: {
          id: { in: ids },
          workspaceId,
          status: ConventionStatus.ACTIVE,
        },
      });
      for (const conv of activated) {
        this.fireKgHook(conv, 'upsert');
      }
    }

    return result.count;
  }

  /**
   * `readableSpaceIds` narrows the tiles to the same rows the
   * list beneath them returns.
   *
   * Scoping the STATS is not decoration. A count that
   * disagrees with the page it points at is worse than no count - and the
   * security reading is sharper still: an unfiltered "Active: 47" above a
   * filtered list of 12 publishes the *size* of what was hidden, which is the
   * one fact the isolation exists to withhold.
   */
  async getStats(
    workspaceId: string,
    readableSpaceIds?: string[]
  ): Promise<ConventionStats> {
    const reachable =
      readableSpaceIds !== undefined
        ? { OR: visibleScopeArms(readableSpaceIds, { multiTarget: true }) }
        : {};

    // Privacy: workspace-wide convention stats power a SHARED
    // Always-on rows are excluded for list/stat parity: the
    // Rules library filters `alwaysInject` out of the list it renders (they
    // have their own /context/always-on page), so counting them here made the
    // "Active" tile disagree with the rows directly underneath it.
    const excludeHiddenRows = {
      alwaysInject: false,
    };
    const [conventions, aggregation] = await Promise.all([
      this.prisma.convention.findMany({
        where: { workspaceId, ...excludeHiddenRows, ...reachable },
        select: { status: true, category: true, source: true },
      }),
      this.prisma.convention.aggregate({
        where: { workspaceId, ...excludeHiddenRows, ...reachable },
        _sum: { injectionCount: true },
      }),
    ]);

    const byCategory: Record<string, number> = {};
    const bySource: Record<string, number> = {};
    let active = 0;
    let draft = 0;
    let archived = 0;

    for (const c of conventions) {
      if (c.status === ConventionStatus.ACTIVE) active++;
      else if (c.status === ConventionStatus.DRAFT) draft++;
      else if (c.status === ConventionStatus.ARCHIVED) archived++;

      byCategory[c.category] = (byCategory[c.category] ?? 0) + 1;
      bySource[c.source] = (bySource[c.source] ?? 0) + 1;
    }

    return {
      total: conventions.length,
      active,
      draft,
      archived,
      totalInjections: aggregation._sum.injectionCount ?? 0,
      byCategory,
      bySource,
    };
  }

  private async archiveContradicting(
    activatedId: string,
    body: string,
    workspaceId: string,
    category: ConventionCategory,
    scopeLevel?: ContextScopeLevel,
    spaceId?: string | null
  ): Promise<void> {
    const where: Prisma.ConventionWhereInput = {
      workspaceId,
      category,
      status: ConventionStatus.ACTIVE,
      id: { not: activatedId },
    };

    if (scopeLevel) {
      where.scopeLevel = scopeLevel;
      if (scopeLevel === ContextScopeLevel.PROJECT && spaceId) {
        where.spaceId = spaceId;
      }
    }

    const activeInCategory = await this.prisma.convention.findMany({
      where,
    });

    // Two rules under one heading are compared on what each says, not on it.
    const toArchive = activeInCategory.filter((c) => {
      const [mine, theirs] = withoutSharedTopic(body, c.body);
      return (
        levenshteinSimilarity(normalize(mine), normalize(theirs)) >=
        SIMILARITY_THRESHOLD
      );
    });

    if (toArchive.length > 0) {
      await this.prisma.convention.updateMany({
        where: { id: { in: toArchive.map((c) => c.id) } },
        data: { status: ConventionStatus.ARCHIVED },
      });

      for (const conv of toArchive) {
        // The one supersession the product already performs: a newly activated
        // rule archives the near-duplicates it contradicts (Levenshtein ≥ 0.8, in
        // the same category and scope). Supersession detection widens the detector; this labels the
        // retirements it already causes, which is why the ledger's first week can
        // show a `supersession` count at all.
        this.fireKgHook(conv, 'revoke', 'supersession');
      }

      logger.info('Archived contradicting conventions', {
        activatedId,
        archivedIds: toArchive.map((c) => c.id),
        archivedBodies: toArchive.map((c) => c.body),
      });
    }
  }

  // Entity-service KG hooks enqueue into the durable outbox instead of calling
  // the KG service directly. The outbox worker retries on transient failures;
  // the nightly atom-status reconciliation sweep catches any row whose enqueue
  // failed outright (so a process crash between the entity update and the
  // enqueue doesn't strand an atom).
  //
  // The enqueue is still fire-and-forget here because most call sites
  // (archive(), bulkUpdateStatus(), archiveContradicting()) sit outside an
  // enclosing transaction. The approval path keeps its in-tx enqueue via
  // `skipKgHook` so atomicity is preserved where it matters most.
  private fireKgHook(
    convention: Pick<
      Convention,
      | 'id'
      | 'body'
      | 'category'
      | 'scopeLevel'
      | 'workspaceId'
      | 'spaceId'
      // The target SET. Without it in the payload the atom is
      // re-tagged for `spaceIds[0]` on every hook, so a multi-target rule would
      // narrow itself back to one Space the first time anyone edited it.
      | 'spaceIds'
      | 'kind'
      // Carried so an entity-hook re-upsert re-derives the
      // atom's provisional marker from the row (never regresses a graduated atom
      // back to provisional, nor drops a still-provisional one to full weight).
      | 'autoProvisional'
      // Always-on marker - carried so a re-upsert re-derives the standing-rule
      // flag from the row (a toggle in the /context/always-on page takes effect).
      | 'alwaysInject'
      // Carried for attribution: `ownerId` is the author, `createdById` the
      // not-NULL fallback.
      | 'ownerId'
      | 'createdById'
    >,
    action: 'upsert' | 'revoke',
    /**
     * Why this rule is leaving recall. Ignored on
     * `upsert`, which the ledger reads as `authored` from the writer type.
     *
     * Every revoke of a convention arrives through one outbox kind, so the
     * cause has to ride the payload or be lost: the drain cannot tell a human
     * archive from the expiry sweep from `archiveContradicting`. Omitted, so the
     * ledger records `unspecified`, deliberately, rather than defaulting to a
     * person.
     */
    cause?: KgLedgerCause
  ): void {
    void (async () => {
      void serviceRegistry
        .getContextVersionService()
        .bump(convention.workspaceId);
      try {
        const outbox = serviceRegistry.getContextOutboxService();
        if (action === 'upsert') {
          await outbox.enqueue({
            workspaceId: convention.workspaceId,
            kind: ContextOutboxKind.CONVENTION_UPSERT,
            payload: {
              conventionId: convention.id,
              body: convention.body,
              category: convention.category,
              scopeLevel: convention.scopeLevel,
              workspaceId: convention.workspaceId,
              spaceId: convention.spaceId,
              spaceIds: convention.spaceIds,
              kind: convention.kind,
              // Re-derive the provisional marker from the row.
              autoProvisional: convention.autoProvisional,
              // Re-derive the always-on marker from the row.
              alwaysInject: convention.alwaysInject,
            },
          });
        } else {
          await outbox.enqueue({
            workspaceId: convention.workspaceId,
            kind: ContextOutboxKind.CONVENTION_REVOKE,
            payload: {
              conventionId: convention.id,
              workspaceId: convention.workspaceId,
              // The drain spreads this payload straight into
              // `revokeConventionAtom`, so the cause survives the queue. A row
              // enqueued before this field existed drains as `unspecified`.
              ...(cause ? { cause } : {}),
            },
          });
        }
      } catch (error) {
        logger.warn(
          '[ConventionService] outbox enqueue failed (reconciliation will catch up)',
          {
            conventionId: convention.id,
            action,
            error: error instanceof Error ? error.message : 'unknown',
          }
        );
      }

      // REVIEW_CATCH producer. A human revoking or archiving an active
      // (injectable) convention is the honest "this rule was caught/overridden"
      // negative signal. Fire-and-forget, flag-gated and swallow-on-fail inside
      // recordReviewCatch, so it never blocks the revoke. The atom is being
      // removed (CONVENTION_REVOKE above), so this records telemetry only; the
      // trust score consumes it later.
      //
      // Only `cause === 'human'`: a machine act (the expiry sweep, the retirement
      // detector) is not a person's judgement and must not be recorded as one.
      if (action === 'revoke' && cause === 'human') {
        void serviceRegistry.getKnowledgeGraphService().recordReviewCatch({
          workspaceId: convention.workspaceId,
          atomId: `ka_conv_${convention.id}`,
          spaceId: convention.spaceId,
          reason: 'revoke',
        });
      }
    })();
  }
}
