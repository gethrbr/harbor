import {
  ContextOutboxKind,
  ContextScopeLevel,
  ConventionCategory,
  ConventionSource,
  ConventionStatus,
  Prisma,
  Fact,
  FactType,
} from '@prisma/client';

import { visibleScopeArms } from '@/lib/authz/knowledge-scope';
import { AUTHOR_IDENTITY_SELECT } from '@/lib/kg/author-identity';
import type {
  KgLedgerCause,
  MachineArchiveCause,
} from '@/lib/kg/corpus-ledger';
import { restoreClearsPassedExpiry } from '@/lib/kg/horizon';
import { STORED_FACT_ID_KEY } from '@/lib/kg/stored-values';
import { factStillUnusedWhere } from '@/lib/kg/unused-rule-guard';
import { restoreReviewStamp } from '@/lib/kg/unused-rule-policy';
import logger from '@/lib/utils/logger';
import { AppError } from '@/middleware/error-handler';

import { BaseService } from './base.service';
import { serviceRegistry } from './service-registry';

export interface FactFilters {
  status?: ConventionStatus;
  type?: FactType;
  category?: ConventionCategory;
  source?: ConventionSource;
  spaceId?: string;
  scopeLevel?: ContextScopeLevel;
  /**
   * The Spaces this caller may read, from
   * `lib/authz/knowledge-scope.visibleSpaceIds`.
   *
   * `undefined` means unfiltered, so each user-facing caller must set it. Same
   * contract as `RecommendationFilters.readableSpaceIds`. An empty array is
   * not `undefined`: it means "reaches no Space" and hides every PROJECT-scoped
   * row.
   */
  readableSpaceIds?: string[];
}

interface CreateFactInput {
  name: string;
  description: string;
  content: string;
  type: FactType;
  category: ConventionCategory;
  workspaceId: string;
  createdById: string;
  spaceId?: string | null;
  scopeLevel?: ContextScopeLevel;
  source?: ConventionSource;
  status?: ConventionStatus;
  // See ConventionService.CreateConventionInput.
  ownerId?: string | null;
  /**
   * The repo this memory's file references are relative to, normalized.
   * Absent stays absent: NULL means nobody established the origin.
   */
  originRepoUrl?: string | null;
  /**
   * Whose knowledge this is, as an
   * `IntegrationUserMapping.id`. Distinct from `createdById`, which is whoever
   * caused the row to exist. NULL for anything a person here wrote themselves.
   */
  authorIdentityId?: string | null;
}

interface UpdateFactInput {
  name?: string;
  description?: string;
  content?: string;
  type?: FactType;
  category?: ConventionCategory;
  status?: ConventionStatus;
  spaceId?: string | null;
  scopeLevel?: ContextScopeLevel;
  // See ConventionService.UpdateConventionInput.
  ownerId?: string | null;
  lastReviewedAt?: Date | null;
  // Content-expiry horizon (see Fact.expiresAt).
  expiresAt?: Date | null;
  // See Fact.autoProvisional. Written by approval
  // only; the API's update schema does not accept it.
  autoProvisional?: boolean;
}

const FACT_INCLUDE = {
  createdBy: {
    select: { id: true, name: true, email: true, avatar: true },
  },
  // See ConventionService for the contract.
  authorIdentity: { select: AUTHOR_IDENTITY_SELECT },
  // See ConventionService for the contract.
  owner: {
    select: { id: true, name: true, email: true, avatar: true },
  },
  space: {
    select: { id: true, name: true },
  },
  // The proposal's origin, for /knowledge's Source menu: without it a captured
  // memory reads as typed in by hand. Same two columns the rule list names its
  // origin by; see ConventionService.
  recommendation: {
    select: { sourceType: true, capturedBy: true },
  },
} satisfies Prisma.FactInclude;

export type FactWithRelations = Prisma.FactGetPayload<{
  include: typeof FACT_INCLUDE;
}>;

export class FactService extends BaseService {
  /** The one `where` behind both {@link list} and {@link count}. See
   * `ConventionService.buildListWhere` for why they share it. */
  private buildListWhere(
    workspaceId: string,
    filters?: FactFilters
  ): Prisma.FactWhereInput {
    return {
      workspaceId,
      ...(filters?.status && { status: filters.status }),
      ...(filters?.type && { type: filters.type }),
      ...(filters?.category && { category: filters.category }),
      ...(filters?.source && { source: filters.source }),
      ...(filters?.spaceId && { spaceId: filters.spaceId }),
      ...(filters?.scopeLevel && { scopeLevel: filters.scopeLevel }),
      // Space isolation on the Memories library. `multiTarget: false` because
      // `Fact` keeps one target, so there is no `spaceIds[]` to OR in.
      // A flat `OR` is safe only because this object carries no other
      // disjunction (see `ConventionService.buildListWhere`).
      ...(filters?.readableSpaceIds !== undefined && {
        OR: visibleScopeArms(filters.readableSpaceIds, {
          multiTarget: false,
        }),
      }),
    };
  }

  async list(
    workspaceId: string,
    filters?: FactFilters
  ): Promise<FactWithRelations[]> {
    return this.prisma.fact.findMany({
      where: this.buildListWhere(workspaceId, filters),
      include: FACT_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
  }

  /** Same predicate as {@link list}, counted rather than fetched. */
  async count(workspaceId: string, filters?: FactFilters): Promise<number> {
    return this.prisma.fact.count({
      where: this.buildListWhere(workspaceId, filters),
    });
  }

  async getById(id: string, workspaceId: string): Promise<FactWithRelations> {
    const memory = await this.prisma.fact.findFirst({
      where: { id, workspaceId },
      include: FACT_INCLUDE,
    });

    if (!memory) {
      throw new AppError('Fact not found', 404);
    }

    return memory;
  }

  async create(input: CreateFactInput): Promise<FactWithRelations> {
    const memory = await this.prisma.fact.create({
      data: {
        name: input.name,
        description: input.description,
        content: input.content,
        type: input.type,
        category: input.category,
        source: input.source ?? ConventionSource.MANUAL,
        status: input.status ?? ConventionStatus.DRAFT,
        scopeLevel: input.scopeLevel ?? ContextScopeLevel.WORKSPACE,
        workspaceId: input.workspaceId,
        spaceId: input.spaceId ?? null,
        createdById: input.createdById,
        // See ConventionService.create for the default policy.
        ownerId: input.ownerId ?? input.createdById,
        // A DRAFT minted by the connector never passes through
        // `approveFact`'s create branch (that branch only runs when there
        // is no linked row), so an origin written only there would be lost for
        // exactly the rows connectors produce.
        originRepoUrl: input.originRepoUrl ?? null,
        authorIdentityId: input.authorIdentityId ?? null,
      },
      include: FACT_INCLUDE,
    });

    if (memory.status === ConventionStatus.ACTIVE) {
      this.fireKgHook(memory, 'upsert');
    }

    return memory;
  }

  async update(
    id: string,
    workspaceId: string,
    data: UpdateFactInput,
    // See convention.service.ts for the contract; lets the
    // approval transaction own the durable enqueue.
    options?: { skipKgHook?: boolean }
  ): Promise<FactWithRelations> {
    const existing = await this.prisma.fact.findFirst({
      where: { id, workspaceId },
    });

    if (!existing) {
      throw new AppError('Fact not found', 404);
    }

    const becomingActive =
      data.status === ConventionStatus.ACTIVE &&
      existing.status !== ConventionStatus.ACTIVE;
    const wasActive = existing.status === ConventionStatus.ACTIVE;

    const updated = await this.prisma.fact.update({
      where: { id },
      // A restore is a review - see `restoreReviewStamp` in
      // `convention.service.ts` for why and for what it fixes.
      data: {
        ...data,
        ...restoreReviewStamp(becomingActive, data.lastReviewedAt),
        ...restoreClearsPassedExpiry(
          becomingActive,
          existing.expiresAt,
          data.expiresAt
        ),
      },
      include: FACT_INCLUDE,
    });

    if (options?.skipKgHook) {
      return updated;
    }

    if (updated.status === ConventionStatus.ACTIVE) {
      const contentChanged =
        wasActive &&
        (data.name !== undefined ||
          data.content !== undefined ||
          data.type !== undefined ||
          data.category !== undefined ||
          data.scopeLevel !== undefined ||
          data.spaceId !== undefined);
      if (becomingActive || contentChanged) {
        this.fireKgHook(updated, 'upsert');
      }
    } else if (wasActive) {
      // An explicit status change on the API - a person. (The expiry sweep goes
      // through `archive`, which reads its cause off the row.)
      this.fireKgHook(updated, 'revoke', 'human');
    }

    return updated;
  }

  async archive(
    id: string,
    workspaceId: string,
    machineCause?: MachineArchiveCause
  ): Promise<FactWithRelations> {
    const existing = await this.prisma.fact.findFirst({
      where: { id, workspaceId },
    });

    if (!existing) {
      throw new AppError('Fact not found', 404);
    }

    // ACTIVE -> ARCHIVED is claimed in the WHERE, so two archives at once (a
    // person and the expiry sweep) fire ONE revoke with one cause, not two.
    const wasActive =
      existing.status === ConventionStatus.ACTIVE &&
      (
        await this.prisma.fact.updateMany({
          where: { id, status: ConventionStatus.ACTIVE },
          data: { status: ConventionStatus.ARCHIVED },
        })
      ).count === 1;

    const archived = wasActive
      ? await this.prisma.fact.findUniqueOrThrow({
          where: { id },
          include: FACT_INCLUDE,
        })
      : await this.prisma.fact.update({
          where: { id },
          data: { status: ConventionStatus.ARCHIVED },
          include: FACT_INCLUDE,
        });

    if (wasActive) {
      // The ledger cause is derived from the row, never from the caller: `archive()` serves
      // both a person on the API and the daily connector-expiry sweep, which
      // selects on this very predicate. See `ConventionService.archive`, which
      // also explains why the retirement detector, the third caller, passes a type that cannot say
      // `'human'` rather than a free-form cause.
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
   * A machine's archive, but only if the row is still ACTIVE and still matches
   * what the machine judged. The expiry sweep and the deleted-path pass read
   * their rows first and archive later, so an edit in between must not be
   * overwritten. `guard` carries the predicate the caller selected on, and it
   * lives in the WHERE (see `archiveIfStillUnused` for why a re-read is not
   * enough).
   *
   * @returns the archived row, or `null` when the guard fails.
   */
  async archiveIfStillActive(
    id: string,
    workspaceId: string,
    guard: Prisma.FactWhereInput,
    cause: MachineArchiveCause
  ): Promise<FactWithRelations | null> {
    const claimed = await this.prisma.fact.updateMany({
      where: { ...guard, id, workspaceId, status: ConventionStatus.ACTIVE },
      data: { status: ConventionStatus.ARCHIVED },
    });
    if (claimed.count === 0) return null;

    const archived = await this.prisma.fact.findUniqueOrThrow({
      where: { id },
      include: FACT_INCLUDE,
    });
    this.fireKgHook(archived, 'revoke', cause);
    return archived;
  }

  /**
   * The conditional archive, on the other
   * kind. See `ConventionService.archiveIfStillUnused` for why the predicate is
   * in the `WHERE` and not in a read before it.
   *
   * One clause shorter than its twin, and the absence is real rather than an
   * oversight: a Fact row cannot be pinned always-on, so there is no
   * `alwaysInject` column here to re-check. A memory on trial
   * (`autoProvisional`) is provisional decay's, and `unused-rule-policy.ts`
   * already exempts it, so the guard re-checks that clause as its twin does.
   */
  async archiveIfStillUnused(
    id: string,
    workspaceId: string,
    cutoff: Date,
    now: Date
  ): Promise<FactWithRelations | null> {
    const claimed = await this.prisma.fact.updateMany({
      where: factStillUnusedWhere(id, workspaceId, cutoff, now),
      data: { status: ConventionStatus.ARCHIVED },
    });
    if (claimed.count === 0) return null;

    const archived = await this.prisma.fact.findUniqueOrThrow({
      where: { id },
      include: FACT_INCLUDE,
    });

    this.fireKgHook(archived, 'revoke', 'unused');

    return archived;
  }

  async bulkUpdateStatus(
    workspaceId: string,
    ids: string[],
    status: ConventionStatus
  ): Promise<number> {
    const previouslyActive = await this.prisma.fact.findMany({
      where: { id: { in: ids }, workspaceId, status: ConventionStatus.ACTIVE },
      select: { id: true },
    });
    const wasActiveSet = new Set(previouslyActive.map((m) => m.id));

    const result = await this.prisma.fact.updateMany({
      where: { id: { in: ids }, workspaceId },
      data: { status },
    });

    if (status === ConventionStatus.ACTIVE) {
      // The bulk bar's restore, stamped like the single-row one. Second
      // statement for the same reason as on the convention side: the updateMany
      // above matches the already-ACTIVE rows too.
      const restoredIds = ids.filter((id) => !wasActiveSet.has(id));
      if (restoredIds.length > 0) {
        await this.prisma.fact.updateMany({
          where: { id: { in: restoredIds }, workspaceId },
          data: { lastReviewedAt: new Date() },
        });
        // A restore outlives a passed date (`restoreClearsPassedExpiry`).
        await this.prisma.fact.updateMany({
          where: {
            id: { in: restoredIds },
            workspaceId,
            expiresAt: { lte: new Date() },
          },
          data: { expiresAt: null },
        });
      }

      // Only the rows that actually transitioned, as in
      // `ConventionService.bulkUpdateStatus`: re-upserting an already-ACTIVE
      // memory destroys nothing but would enqueue a needless outbox row for it.
      const activated = await this.prisma.fact.findMany({
        where: { id: { in: ids }, workspaceId },
      });
      for (const mem of activated) {
        if (wasActiveSet.has(mem.id)) continue;
        this.fireKgHook(mem, 'upsert');
      }
    } else if (status === ConventionStatus.ARCHIVED) {
      const archived = await this.prisma.fact.findMany({
        where: { id: { in: ids }, workspaceId },
      });
      for (const mem of archived) {
        if (wasActiveSet.has(mem.id)) {
          this.fireKgHook(mem, 'revoke', 'human');
        }
      }
    }

    return result.count;
  }

  // Bulk re-scope. See ConventionService.bulkRescope for the
  // contract notes.
  async bulkRescope(
    workspaceId: string,
    ids: string[],
    scope: {
      scopeLevel: ContextScopeLevel;
      spaceId: string | null;
    }
  ): Promise<number> {
    const result = await this.prisma.fact.updateMany({
      where: { id: { in: ids }, workspaceId },
      data: {
        scopeLevel: scope.scopeLevel,
        spaceId: scope.spaceId,
      },
    });

    if (result.count > 0) {
      const activated = await this.prisma.fact.findMany({
        where: {
          id: { in: ids },
          workspaceId,
          status: ConventionStatus.ACTIVE,
        },
      });
      for (const mem of activated) {
        this.fireKgHook(mem, 'upsert');
      }
    }

    return result.count;
  }

  // See ConventionService.fireKgHook for the rationale.
  private fireKgHook(
    tm: Pick<
      Fact,
      | 'id'
      | 'name'
      | 'content'
      | 'type'
      | 'category'
      | 'scopeLevel'
      | 'workspaceId'
      | 'spaceId'
      | 'autoProvisional'
    >,
    action: 'upsert' | 'revoke',
    /** Why it is leaving recall; see `ConventionService.fireKgHook`. */
    cause?: KgLedgerCause
  ): void {
    void (async () => {
      void serviceRegistry.getContextVersionService().bump(tm.workspaceId);
      try {
        const outbox = serviceRegistry.getContextOutboxService();
        if (action === 'upsert') {
          await outbox.enqueue({
            workspaceId: tm.workspaceId,
            kind: ContextOutboxKind.FACT_UPSERT,
            payload: {
              [STORED_FACT_ID_KEY]: tm.id,
              name: tm.name,
              content: tm.content,
              type: tm.type,
              category: tm.category,
              scopeLevel: tm.scopeLevel,
              workspaceId: tm.workspaceId,
              spaceId: tm.spaceId,
              autoProvisional: tm.autoProvisional,
            },
          });
        } else {
          await outbox.enqueue({
            workspaceId: tm.workspaceId,
            kind: ContextOutboxKind.FACT_REVOKE,
            payload: {
              [STORED_FACT_ID_KEY]: tm.id,
              workspaceId: tm.workspaceId,
              // The ledger cause, spread straight into `revokeFactAtom` by the drain.
              ...(cause ? { cause } : {}),
            },
          });
        }
      } catch (error) {
        logger.warn(
          '[FactService] outbox enqueue failed (reconciliation will catch up)',
          {
            factId: tm.id,
            action,
            error: error instanceof Error ? error.message : 'unknown',
          }
        );
      }
    })();
  }
}
