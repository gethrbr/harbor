import { type PrismaClient } from '@prisma/client';

import { visibleScopeArms } from '@/lib/authz/knowledge-scope';

export type SpawnInjectionOutcome =
  | 'OK'
  | 'EMPTY'
  | 'DEGRADED_NO_BINDING'
  | 'DEGRADED_KG_FAIL'
  | 'OFFLINE';

// Aggregates the InjectionStage
// tile of the layer-overview hero. One DB pass via groupBy on outcome (the
// `(workspaceId, outcome, occurredAt)` index added in #1 covers this) plus
// a parallel avg over OK rows. EMPTY is the user-facing "empty injection"
// counter - atomCount=0 OR outcome=EMPTY both signal the same thing to a
// reader. Coverage = sessions that resolved to at least one atom / total.
const DAY_MS = 24 * 60 * 60 * 1000;

export type InjectionLogWindow = '7d' | '30d';

interface InjectionLogStats {
  readonly window: InjectionLogWindow;
  readonly sessions: number;
  readonly atomsPerSessionAvg: number;
  readonly emptyInjections: number;
  readonly coveragePct: number;
  readonly byOutcome: Record<SpawnInjectionOutcome, number>;
}

const WINDOW_DAYS: Record<InjectionLogWindow, number> = { '7d': 7, '30d': 30 };

const ZERO_BY_OUTCOME: Record<SpawnInjectionOutcome, number> = {
  OK: 0,
  EMPTY: 0,
  DEGRADED_NO_BINDING: 0,
  DEGRADED_KG_FAIL: 0,
  OFFLINE: 0,
};

export const getInjectionLogStats = async (
  prisma: PrismaClient,
  workspaceId: string,
  window: InjectionLogWindow = '7d'
): Promise<InjectionLogStats> => {
  const since = new Date(Date.now() - WINDOW_DAYS[window] * DAY_MS);

  const [groupedRows, okAtomAvg] = await Promise.all([
    prisma.spawnInjectionLog.groupBy({
      by: ['outcome'],
      where: { workspaceId, occurredAt: { gte: since } },
      _count: true,
    }),
    prisma.spawnInjectionLog.aggregate({
      where: {
        workspaceId,
        occurredAt: { gte: since },
        outcome: 'OK',
      },
      _avg: { atomCount: true },
    }),
  ]);

  const byOutcome: Record<SpawnInjectionOutcome, number> = {
    ...ZERO_BY_OUTCOME,
  };
  let sessions = 0;
  for (const row of groupedRows) {
    const count = row._count;
    byOutcome[row.outcome as SpawnInjectionOutcome] = count;
    sessions += count;
  }

  const coveragePct =
    sessions === 0 ? 0 : Math.round((byOutcome.OK / sessions) * 100);

  return {
    window,
    sessions,
    atomsPerSessionAvg: Math.round((okAtomAvg._avg.atomCount ?? 0) * 10) / 10,
    emptyInjections: byOutcome.EMPTY,
    coveragePct,
    byOutcome,
  };
};

// ─── Observe: per-session detail + per-atom "where injected"
//
// Atom-id prefixes that map a manifest atom back to its live entity row.
// Mirrors the write-side derivation in knowledge-graph.service.ts:
//   ka_conv_<conventionId>  · ka_tmem_<factId>
// `ka_mem_<fileHash>_<i>` (Fact CHUNK atoms) can't be mapped back to a
// single row without re-reading every chunk's metadata, so it resolves to a
// generic MEMORY_CHUNK label (same caveat as the REVIEW_CATCH chip).
const CONVENTION_ATOM_PREFIX = 'ka_conv_';
const FACT_ATOM_PREFIX = 'ka_tmem_';
const MEMORY_CHUNK_ATOM_PREFIX = 'ka_mem_';

type ResolvedAtomKind = 'CONVENTION' | 'FACT' | 'MEMORY_CHUNK' | 'UNKNOWN';

export interface ResolvedSessionAtom {
  readonly atomId: string;
  readonly kind: ResolvedAtomKind;
  /** Live entity id (convention/fact) or null for chunk/unknown. */
  readonly entityId: string | null;
  /** Body (convention) or name (memory), or a generic label. */
  readonly label: string;
  /** Entity status when resolvable, else null. Flags atoms archived since. */
  readonly status: string | null;
}

const bucketAtomIds = (
  atomIds: readonly string[]
): {
  conventionIds: string[];
  factIds: string[];
} => {
  const conventionIds: string[] = [];
  const factIds: string[] = [];
  for (const atomId of atomIds) {
    if (atomId.startsWith(CONVENTION_ATOM_PREFIX)) {
      const id = atomId.slice(CONVENTION_ATOM_PREFIX.length);
      if (id) conventionIds.push(id);
    } else if (atomId.startsWith(FACT_ATOM_PREFIX)) {
      const id = atomId.slice(FACT_ATOM_PREFIX.length);
      if (id) factIds.push(id);
    }
  }
  return { conventionIds, factIds };
};

// Turns atom ids into labels for the cite-rate bar, atom usage and brain
// impact, leaving out personal preference atoms (see below).
export const resolveAtoms = async (
  prisma: PrismaClient,
  workspaceId: string,
  atomIds: readonly string[],
  /**
   * The Spaces this caller reaches. Required: `label` for a CONVENTION is the
   * full rule body, and these reads are open to anyone in the workspace, so an atom
   * outside the caller's Spaces must not resolve.
   *
   * An unreachable atom falls to the same `'Rule (removed)'` slot a
   * hard-deleted one does. That ambiguity is deliberate (404, not 403), and the
   * slot is kept so the drawer's count still matches `atomCount`.
   */
  readableSpaceIds: string[]
): Promise<ResolvedSessionAtom[]> => {
  if (atomIds.length === 0) return [];
  const { conventionIds, factIds } = bucketAtomIds(atomIds);
  const multiTargetArms = visibleScopeArms(readableSpaceIds, {
    multiTarget: true,
  });

  const [conventions, facts] = await Promise.all([
    conventionIds.length
      ? prisma.convention.findMany({
          // Privacy: personal PREFERENCE rows are blast-radius-1 and
          // recall only for their owner. This session-detail read is reachable by
          // anyone in the workspace (the injection log carries no owner column, so the
          // endpoint can't owner-scope), so excluding PREFERENCE here stops a person
          // reading a different person's preference body via a known/guessed sessionId.
          where: {
            id: { in: conventionIds },
            workspaceId,
            OR: multiTargetArms,
          },
          select: { id: true, body: true, status: true },
        })
      : Promise.resolve(
          [] as Array<{ id: string; body: string; status: string }>
        ),
    factIds.length
      ? prisma.fact.findMany({
          where: {
            id: { in: factIds },
            workspaceId,
            // `Fact` is single-target - no `spaceIds` column, so no
            // array arm. See `visibleScopeArms`.
            OR: visibleScopeArms(readableSpaceIds, { multiTarget: false }),
          },
          select: { id: true, name: true, status: true },
        })
      : Promise.resolve(
          [] as Array<{ id: string; name: string; status: string }>
        ),
  ]);

  const convMap = new Map(conventions.map((c) => [c.id, c]));
  const tmemMap = new Map(facts.map((m) => [m.id, m]));

  // Preserve injection order; an atomId that does not resolve (entity hard-
  // deleted) keeps its slot so the count in the drawer matches atomCount.
  return atomIds.map((atomId): ResolvedSessionAtom => {
    if (atomId.startsWith(CONVENTION_ATOM_PREFIX)) {
      const entity = convMap.get(atomId.slice(CONVENTION_ATOM_PREFIX.length));
      return {
        atomId,
        kind: 'CONVENTION',
        entityId: entity?.id ?? null,
        label: entity?.body ?? 'Rule (removed)',
        status: entity?.status ?? null,
      };
    }
    if (atomId.startsWith(FACT_ATOM_PREFIX)) {
      const entity = tmemMap.get(atomId.slice(FACT_ATOM_PREFIX.length));
      return {
        atomId,
        kind: 'FACT',
        entityId: entity?.id ?? null,
        label: entity?.name ?? 'Memory (removed)',
        status: entity?.status ?? null,
      };
    }
    if (atomId.startsWith(MEMORY_CHUNK_ATOM_PREFIX)) {
      return {
        atomId,
        kind: 'MEMORY_CHUNK',
        entityId: null,
        label: 'Memory chunk',
        status: null,
      };
    }
    return {
      atomId,
      kind: 'UNKNOWN',
      entityId: null,
      label: atomId,
      status: null,
    };
  });
};

// ─── Recall-after-approve substrate ─────────────────────────────────────────
//
// For a candidate set of atom ids, return each one's most recent first-message
// injection time, so the caller can ask whether an atom was injected after it
// went live. One `hasSome` query rides the `atomIds` GIN index. Atoms never
// injected are absent from the map.
export const getLatestInjectionByAtom = async (
  prisma: PrismaClient,
  workspaceId: string,
  atomIds: string[],
  since?: Date
): Promise<Map<string, Date>> => {
  const latest = new Map<string, Date>();
  if (atomIds.length === 0) return latest;
  const candidates = new Set(atomIds);

  const rows = await prisma.spawnInjectionLog.findMany({
    where: {
      workspaceId,
      atomIds: { hasSome: atomIds },
      ...(since ? { occurredAt: { gte: since } } : {}),
    },
    select: { atomIds: true, occurredAt: true },
  });

  for (const row of rows) {
    for (const id of row.atomIds) {
      if (!candidates.has(id)) continue;
      const prev = latest.get(id);
      if (!prev || row.occurredAt > prev) latest.set(id, row.occurredAt);
    }
  }
  return latest;
};
