import {
  ConflictEntityType,
  ContextEntityType,
  ContextOutboxKind,
  ConventionStatus,
  type ContextScopeLevel,
  type ConventionCategory,
  type ConventionSource,
  type Prisma,
} from '@prisma/client';

import {
  visibleScopeArms,
  type ReadableScopeArm,
} from '@/lib/authz/knowledge-scope';
import {
  conventionAtomKey,
  relationalIdsFromAtomKey,
  factAtomKey,
} from '@/lib/kg/atom-keys';
import { STORED_FACT_ID_KEY } from '@/lib/kg/stored-values';

/**
 * The live side of a conflict is a rule (`Convention`) or a fact (`Fact`).
 *
 * This module is the one place that knows the two tables apart: each conflict
 * reader asks it for an incumbent rather than growing a second branch.
 *
 * `AtomConflict.incumbentId` is a raw id; `AtomConflict.entityType` says which
 * table it is in. Skills stay out: nothing files a skill conflict.
 */
export type IncumbentEntityType = Extract<
  ConflictEntityType,
  'CONVENTION' | 'FACT'
>;

export interface IncumbentRef {
  entityType: IncumbentEntityType;
  /** Raw `Convention.id` or `Fact.id`, never an atom key. */
  id: string;
}

export function isIncumbentEntityType(
  entityType: ConflictEntityType
): entityType is IncumbentEntityType {
  return (
    entityType === ConflictEntityType.CONVENTION ||
    entityType === ConflictEntityType.FACT
  );
}

/** The incumbent's atom key, which is what serve logs and receipts store. */
export function incumbentAtomKey(ref: IncumbentRef): string {
  return ref.entityType === ConflictEntityType.FACT
    ? factAtomKey(ref.id)
    : conventionAtomKey(ref.id);
}

/**
 * The reverse of {@link incumbentAtomKey}, for a caller handed an atom key (a
 * on a citation). Null for an atom that cannot be an incumbent: a document,
 * a skill, a run.
 */
export function incumbentRefFromAtomKey(atomId: string): IncumbentRef | null {
  const { conventionId, factId } = relationalIdsFromAtomKey(atomId);
  if (conventionId) {
    return { entityType: ConflictEntityType.CONVENTION, id: conventionId };
  }
  if (factId) {
    return { entityType: ConflictEntityType.FACT, id: factId };
  }
  return null;
}

/** A map key for one incumbent: the two tables' ids are separate spaces. */
export function incumbentRefKey(ref: IncumbentRef): string {
  return `${ref.entityType}:${ref.id}`;
}

/** What a conflict reader needs from either table. */
export interface ConflictIncumbent extends IncumbentRef {
  /** `Convention.body`, or `Fact.content` (the claim, not its truncations). */
  body: string;
  category: ConventionCategory;
  ownerId: string | null;
  /** An agent's rule that went live without review. Always false for a fact. */
  autoProvisional: boolean;
  source: ConventionSource;
  createdAt: Date;
  recommendationId: string | null;
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
  createdBy: { name: string | null; email: string };
}

type IncumbentReader = Pick<Prisma.TransactionClient, 'convention' | 'fact'>;

/**
 * The ACTIVE incumbents among `refs`, keyed by {@link incumbentRefKey}. An
 * archived or missing one is absent, which every caller reads as "no live
 * conflict here".
 *
 * `readableSpaceIds`, when given, hides a row in a Space the reader does not
 * reach, the same arms `/knowledge` lists by (#86: each side of a pair is
 * filtered where its body is read).
 */
export async function readActiveIncumbents(
  db: IncumbentReader,
  args: {
    workspaceId: string;
    refs: readonly IncumbentRef[];
    readableSpaceIds?: string[];
  }
): Promise<Map<string, ConflictIncumbent>> {
  const { workspaceId, refs, readableSpaceIds } = args;
  const idsOf = (entityType: IncumbentEntityType): string[] => [
    ...new Set(
      refs.filter((r) => r.entityType === entityType).map((r) => r.id)
    ),
  ];
  const conventionIds = idsOf(ConflictEntityType.CONVENTION);
  const factIds = idsOf(ConflictEntityType.FACT);
  // `Convention` is multi-target (`spaceIds[]`); `Fact` is not.
  const readable = (multiTarget: boolean): { OR?: ReadableScopeArm[] } =>
    readableSpaceIds === undefined
      ? {}
      : { OR: visibleScopeArms(readableSpaceIds, { multiTarget }) };

  const [conventions, facts] = await Promise.all([
    conventionIds.length
      ? db.convention.findMany({
          where: {
            id: { in: conventionIds },
            workspaceId,
            status: ConventionStatus.ACTIVE,
            ...readable(true),
          },
          select: {
            id: true,
            body: true,
            category: true,
            ownerId: true,
            autoProvisional: true,
            source: true,
            createdAt: true,
            recommendationId: true,
            scopeLevel: true,
            spaceId: true,
            createdBy: { select: { name: true, email: true } },
          },
        })
      : [],
    factIds.length
      ? db.fact.findMany({
          where: {
            id: { in: factIds },
            workspaceId,
            status: ConventionStatus.ACTIVE,
            ...readable(false),
          },
          select: {
            id: true,
            content: true,
            category: true,
            ownerId: true,
            source: true,
            createdAt: true,
            recommendationId: true,
            scopeLevel: true,
            spaceId: true,
            createdBy: { select: { name: true, email: true } },
          },
        })
      : [],
  ]);

  const out = new Map<string, ConflictIncumbent>();
  for (const c of conventions) {
    const row: ConflictIncumbent = {
      entityType: ConflictEntityType.CONVENTION,
      ...c,
    };
    out.set(incumbentRefKey(row), row);
  }
  for (const { content, ...m } of facts) {
    const row: ConflictIncumbent = {
      entityType: ConflictEntityType.FACT,
      ...m,
      body: content,
      autoProvisional: false,
    };
    out.set(incumbentRefKey(row), row);
  }
  return out;
}

/** One incumbent, or null when it is not active. */
export async function readActiveIncumbent(
  db: IncumbentReader,
  workspaceId: string,
  ref: IncumbentRef
): Promise<ConflictIncumbent | null> {
  const found = await readActiveIncumbents(db, { workspaceId, refs: [ref] });
  return found.get(incumbentRefKey(ref)) ?? null;
}

/**
 * The live rule or fact a proposal became, else null: the reverse of the
 * promotion, for a caller holding only the proposal's id (a revoke that names
 * its staged learning). Either table, like every reader here.
 */
export async function readIncumbentByRecommendation(
  db: IncumbentReader,
  workspaceId: string,
  recommendationId: string
): Promise<IncumbentRef | null> {
  const where = {
    workspaceId,
    recommendationId,
    status: ConventionStatus.ACTIVE,
  };
  const convention = await db.convention.findFirst({
    where,
    select: { id: true },
  });
  if (convention) {
    return { entityType: ConflictEntityType.CONVENTION, id: convention.id };
  }
  const fact = await db.fact.findFirst({ where, select: { id: true } });
  return fact ? { entityType: ConflictEntityType.FACT, id: fact.id } : null;
}

/**
 * Archive an incumbent that lost, guarded on it still being ACTIVE. `false`
 * means a raced resolve or a sweep got there first, and the caller rolls back.
 */
export async function archiveIncumbentTx(
  tx: Pick<Prisma.TransactionClient, 'convention' | 'fact'>,
  ref: IncumbentRef
): Promise<boolean> {
  const where = { id: ref.id, status: ConventionStatus.ACTIVE };
  const data = { status: ConventionStatus.ARCHIVED };
  const { count } =
    ref.entityType === ConflictEntityType.FACT
      ? await tx.fact.updateMany({ where, data })
      : await tx.convention.updateMany({ where, data });
  return count > 0;
}

/**
 * The entity-shaped half of retiring an incumbent: which revoke takes it out of
 * the graph, which audit entity it is, and which receipt column joins to it.
 */
export function retirementShapeFor(ref: IncumbentRef): {
  atomKey: string;
  contextEntityType: ContextEntityType;
  revoke: {
    kind: ContextOutboxKind;
    payload: Record<string, string>;
  };
  receiptIds: { conventionId: string | null; factId: string | null };
} {
  if (ref.entityType === ConflictEntityType.FACT) {
    return {
      atomKey: factAtomKey(ref.id),
      contextEntityType: ContextEntityType.FACT,
      revoke: {
        kind: ContextOutboxKind.FACT_REVOKE,
        payload: { [STORED_FACT_ID_KEY]: ref.id },
      },
      receiptIds: { conventionId: null, factId: ref.id },
    };
  }
  return {
    atomKey: conventionAtomKey(ref.id),
    contextEntityType: ContextEntityType.CONVENTION,
    revoke: {
      kind: ContextOutboxKind.CONVENTION_REVOKE,
      payload: { conventionId: ref.id },
    },
    receiptIds: { conventionId: ref.id, factId: null },
  };
}
