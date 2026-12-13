// Impact Dashboard, the loading half: fetch the rows `computeImpact` needs.
//
// Privacy. Labels come from the entity tables through
// `visibleScopeArms`, trimmed to 140 characters, never from `kg_atoms.body`.
// A rule the viewer cannot read is left out of every count, not just hidden
// from the lists, so the totals do not reveal whether it exists.
//
// Reads only. Nothing here writes, so a failure costs the page and never an
// agent's session.

import { type PrismaClient } from '@prisma/client';

import { visibleScopeArms } from '@/lib/authz/knowledge-scope';
import { CONVENTION_ATOM_PREFIX, FACT_ATOM_PREFIX } from '@/lib/kg/atom-keys';
import { trimBodyForAudit } from '@/services/context-event.service';
import {
  type AgentVendor,
  computeImpact,
  type ImpactAtom,
  type ImpactComputed,
  type ImpactServe,
  type MetricValue,
  LONG_TERM_DAYS,
  LOOKBACK_DAYS,
  vendorFromLabel,
} from '@/services/impact-compute';
import { readServedWindow } from '@/services/served-window.service';

export const IMPACT_WINDOWS = [7, 30, 90] as const;
type ImpactWindowDays = (typeof IMPACT_WINDOWS)[number];
export const DEFAULT_IMPACT_WINDOW: ImpactWindowDays = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Postgres bind-parameter headroom for `IN` lists. */
const ID_CHUNK = 5_000;

/** In-app and Slack Ask answer a person, not an agent session. */
const isAskSurface = (surface: string | null): boolean =>
  surface !== null && surface.endsWith('-ask');

export interface ImpactCapabilities {
  /** Any rule, memory or agent activity exists, so the memory half has something to say. */
  readonly memory: boolean;
  readonly github: boolean;
  /** Agents seen delivering in the lookback (named ones only). */
  readonly vendors: AgentVendor[];
  readonly rules: number;
}

export interface ImpactHealth {
  /** Two rules that may disagree, waiting on a person. A detection, not a verdict. */
  readonly possibleConflicts: number;
  /** Rules whose latest reality check said the code now does otherwise. */
  readonly contradicted: number;
  /** Live rules at least 14 days old that no agent session has received in 180 days. */
  readonly neverDelivered: number;
}

export interface ReviewSeriesPoint {
  /** UTC day, `YYYY-MM-DD`. */
  readonly date: string;
  /** PRs whose latest posted review in the window landed this day. */
  readonly prs: number;
  /** Findings shown by those reviews. */
  readonly findings: number;
}

/** Every posted review since the App went in, not only this window. */
export interface ReviewAllTime {
  /** Distinct PRs with a posted Harbor review. */
  readonly prsReviewed: number;
  /** The first posted review, or null when there is none yet. */
  readonly since: string | null;
}

/** The dashboard's code-review block. */
export interface GitHubImpact {
  readonly prsReviewed: MetricValue;
  readonly findingsShown: MetricValue;
  readonly markedHelpful: MetricValue;
  readonly reposCovered: MetricValue;
  /** Daily, summing to the window's totals, so a running total ends on the tile. */
  readonly series: readonly ReviewSeriesPoint[];
  readonly allTime: ReviewAllTime;
}

type ImpactPayload = Omit<ImpactComputed, 'deliveredAtomIds'> & {
  readonly github: GitHubImpact | null;
  readonly windowDays: ImpactWindowDays;
  readonly asOf: string;
  /** Oldest serve row the read reached, or null when there were none. */
  readonly trackingSince: string | null;
  /** The read hit its row cap, so the oldest part of the lookback is missing. */
  readonly truncated: boolean;
  readonly features: ImpactCapabilities;
  readonly health: ImpactHealth;
};

interface ImpactOptions {
  readonly readableSpaceIds: string[];
  readonly windowDays?: number;
  readonly now?: Date;
}

function normalizeWindow(raw: number | undefined): ImpactWindowDays {
  return IMPACT_WINDOWS.find((days) => days === raw) ?? DEFAULT_IMPACT_WINDOW;
}

const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
};

const stripPrefix = (atomIds: Iterable<string>, prefix: string): string[] => {
  const ids: string[] = [];
  for (const atomId of atomIds) {
    if (atomId.startsWith(prefix) && atomId.length > prefix.length) {
      ids.push(atomId.slice(prefix.length));
    }
  }
  return ids;
};

/**
 * Every LIVE rule the viewer can read that one of `atomIds` names. Memory
 * chunks and unknown ids are dropped: they have no title or age to show.
 */
async function loadAtoms(
  prisma: PrismaClient,
  workspaceId: string,
  atomIds: ReadonlySet<string>,
  readableSpaceIds: string[]
): Promise<Map<string, ImpactAtom>> {
  const multi = visibleScopeArms(readableSpaceIds, { multiTarget: true });
  const single = visibleScopeArms(readableSpaceIds, { multiTarget: false });
  const conventionIds = stripPrefix(atomIds, CONVENTION_ATOM_PREFIX);
  const memoryIds = stripPrefix(atomIds, FACT_ATOM_PREFIX);

  const [conventions, memories] = await Promise.all([
    Promise.all(
      chunks(conventionIds, ID_CHUNK).map((ids) =>
        prisma.convention.findMany({
          where: { id: { in: ids }, workspaceId, OR: multi },
          select: {
            id: true,
            body: true,
            createdAt: true,
            createdById: true,
            source: true,
            alwaysInject: true,
          },
        })
      )
    ),
    Promise.all(
      chunks(memoryIds, ID_CHUNK).map((ids) =>
        prisma.fact.findMany({
          where: { id: { in: ids }, workspaceId, OR: single },
          select: { id: true, name: true, createdAt: true, createdById: true },
        })
      )
    ),
  ]);

  const atoms = new Map<string, ImpactAtom>();
  for (const row of conventions.flat()) {
    const atomId = `${CONVENTION_ATOM_PREFIX}${row.id}`;
    atoms.set(atomId, {
      atomId,
      entityId: row.id,
      kind: 'CONVENTION',
      label: trimBodyForAudit(row.body) ?? 'Rule',
      createdAt: row.createdAt,
      createdById: row.createdById,
      origin: row.source,
      alwaysOn: row.alwaysInject,
    });
  }
  for (const row of memories.flat()) {
    const atomId = `${FACT_ATOM_PREFIX}${row.id}`;
    atoms.set(atomId, {
      atomId,
      entityId: row.id,
      kind: 'FACT',
      label: row.name,
      createdAt: row.createdAt,
      createdById: row.createdById,
      origin: null,
      alwaysOn: false,
    });
  }
  return atoms;
}

async function loadVendors(
  prisma: PrismaClient,
  workspaceId: string,
  surfaceBySession: ReadonlyMap<string, string | null>
): Promise<Map<string, AgentVendor>> {
  const sessionIds = [...surfaceBySession.keys()];
  const rows = (
    await Promise.all(
      chunks(sessionIds, ID_CHUNK).map((ids) =>
        prisma.agentSession.findMany({
          where: { workspaceId, sessionId: { in: ids } },
          select: { sessionId: true, vendor: true },
        })
      )
    )
  ).flat();
  const vendors = new Map<string, AgentVendor>();
  for (const row of rows)
    vendors.set(row.sessionId, vendorFromLabel(row.vendor));
  for (const [sessionId, surface] of surfaceBySession) {
    if (vendors.get(sessionId) && vendors.get(sessionId) !== 'unknown')
      continue;
    vendors.set(sessionId, vendorFromLabel(surface));
  }
  return vendors;
}

async function loadCitations(
  prisma: PrismaClient,
  workspaceId: string,
  since: Date
): Promise<Map<string, Set<string>>> {
  const rows = await prisma.sessionCitation.findMany({
    where: { workspaceId, occurredAt: { gte: since } },
    select: { sessionId: true, citedAtomIds: true },
  });
  const bySession = new Map<string, Set<string>>();
  for (const row of rows) {
    const set = bySession.get(row.sessionId) ?? new Set<string>();
    for (const atomId of row.citedAtomIds) set.add(atomId);
    bySession.set(row.sessionId, set);
  }
  return bySession;
}

async function loadHealth(
  prisma: PrismaClient,
  workspaceId: string,
  readableSpaceIds: string[],
  deliveredAtomIds: ReadonlySet<string>,
  now: Date
): Promise<{ health: ImpactHealth; rules: number }> {
  const multi = visibleScopeArms(readableSpaceIds, { multiTarget: true });
  const single = visibleScopeArms(readableSpaceIds, { multiTarget: false });
  const settledBefore = new Date(now.getTime() - LONG_TERM_DAYS * DAY_MS);

  const [conventions, memories, openConflicts, contradictedChecks] =
    await Promise.all([
      prisma.convention.findMany({
        where: { workspaceId, status: 'ACTIVE', OR: multi },
        select: { id: true, createdAt: true, alwaysInject: true },
      }),
      prisma.fact.findMany({
        where: { workspaceId, status: 'ACTIVE', OR: single },
        select: { id: true, createdAt: true },
      }),
      // Rows, not a count: Home is readable by anyone in the workspace, so a conflict only counts
      // when its live rule is one this viewer can read (filtered below).
      prisma.atomConflict.findMany({
        where: {
          workspaceId,
          entityType: 'CONVENTION',
          resolution: { in: ['PENDING', 'ROUTED'] },
          resolvedAt: null,
        },
        select: { incumbentId: true },
      }),
      prisma.atomRealityCheck.findMany({
        where: { workspaceId, verdict: 'contradicted' },
        select: { atomId: true },
        distinct: ['atomId'],
      }),
    ]);

  const liveConventions = new Set(conventions.map((row) => row.id));
  const possibleConflicts = openConflicts.filter((row) =>
    liveConventions.has(row.incumbentId)
  ).length;
  const contradicted = contradictedChecks.filter((row) =>
    liveConventions.has(row.atomId.replace(CONVENTION_ATOM_PREFIX, ''))
  ).length;

  let neverDelivered = 0;
  for (const row of conventions) {
    if (row.alwaysInject || row.createdAt > settledBefore) continue;
    if (!deliveredAtomIds.has(`${CONVENTION_ATOM_PREFIX}${row.id}`)) {
      neverDelivered += 1;
    }
  }
  for (const row of memories) {
    if (row.createdAt > settledBefore) continue;
    if (!deliveredAtomIds.has(`${FACT_ATOM_PREFIX}${row.id}`)) {
      neverDelivered += 1;
    }
  }

  return {
    health: { possibleConflicts, contradicted, neverDelivered },
    rules: conventions.length + memories.length,
  };
}

/** The serves and rules one viewer's deliveries are built from, read once. */
export interface ImpactDeliveryInput {
  readonly serves: ImpactServe[];
  readonly atoms: Map<string, ImpactAtom>;
  readonly vendorBySession: Map<string, AgentVendor>;
  /** Oldest serve row the read reached, or null when there were none. */
  readonly oldestServedAt: Date | null;
  /** The read hit its row cap, so the oldest part of the lookback is missing. */
  readonly truncated: boolean;
}

/**
 * Read what Harbor served over the lookback, narrowed to agent sessions with a
 * non-empty block, and the rules in it the viewer can read. Shared by the
 * Impact Overview and the memory meter, so both count the same deliveries.
 */
export async function loadImpactDeliveries(
  prisma: PrismaClient,
  workspaceId: string,
  options: { readonly readableSpaceIds: string[]; readonly now: Date }
): Promise<ImpactDeliveryInput> {
  const lookbackStart = new Date(
    options.now.getTime() - LOOKBACK_DAYS * DAY_MS
  );
  const served = await readServedWindow(prisma, {
    workspaceId,
    since: lookbackStart,
    until: options.now,
    spaceIds: options.readableSpaceIds,
  });

  // Agent sessions only, and only serves that put something in context.
  const serves: ImpactServe[] = [];
  const surfaceBySession = new Map<string, string | null>();
  const atomIds = new Set<string>();
  for (const row of served.rows) {
    if (!row.sessionId || row.atomIds.length === 0) continue;
    if (row.blockChars === 0 || isAskSurface(row.surface)) continue;
    serves.push({
      sessionId: row.sessionId,
      userId: row.userId,
      atomIds: row.atomIds,
      occurredAt: row.occurredAt,
    });
    if (!surfaceBySession.has(row.sessionId) || row.surface) {
      surfaceBySession.set(row.sessionId, row.surface);
    }
    for (const atomId of row.atomIds) atomIds.add(atomId);
  }

  const [atoms, vendorBySession] = await Promise.all([
    loadAtoms(prisma, workspaceId, atomIds, options.readableSpaceIds),
    loadVendors(prisma, workspaceId, surfaceBySession),
  ]);
  return {
    serves,
    atoms,
    vendorBySession,
    oldestServedAt: served.oldestServedAt,
    truncated: served.truncated,
  };
}

/**
 * Everything the Impact Overview renders, for one viewer in one workspace.
 */
export async function getImpact(
  prisma: PrismaClient,
  workspaceId: string,
  options: ImpactOptions
): Promise<ImpactPayload> {
  const now = options.now ?? new Date();
  const windowDays = normalizeWindow(options.windowDays);
  const previousStart = new Date(now.getTime() - 2 * windowDays * DAY_MS);

  const [loaded, citedBySession] = await Promise.all([
    loadImpactDeliveries(prisma, workspaceId, {
      readableSpaceIds: options.readableSpaceIds,
      now,
    }),
    loadCitations(prisma, workspaceId, previousStart),
  ]);
  const { serves, atoms, vendorBySession } = loaded;

  const computed = computeImpact({
    now,
    windowDays,
    serves,
    atoms,
    vendorBySession,
    citedBySession,
  });

  const { deliveredAtomIds, ...rest } = computed;
  const { health, rules } = await loadHealth(
    prisma,
    workspaceId,
    options.readableSpaceIds,
    deliveredAtomIds,
    now
  );

  return {
    ...rest,
    github: null,
    windowDays,
    asOf: now.toISOString(),
    trackingSince: loaded.oldestServedAt?.toISOString() ?? null,
    truncated: loaded.truncated,
    features: {
      memory: rules > 0 || serves.length > 0,
      github: false,
      vendors: rest.vendorsSeen,
      rules,
    },
    health,
  };
}
