import { type PrismaClient } from '@prisma/client';

import {
  type ResolvedSessionAtom,
  resolveAtoms,
} from '@/services/spawn-injection-log.service';

// Per-atom served, cited and last used.
//
// The exclusions are applied in the WHERE and the whole window is aggregated in
// Postgres, so the bound (`truncated`) applies to atoms after filtering and
// sorting, not to raw rows. Read-only: nothing here writes, reinforces or gates.

/**
 * Selectable, and the screen states which one it used. 90d is not in the
 * shared `InjectionLogWindow` on purpose: it exists for the "does this
 * workspace have 30 days of serve data yet" heuristic, and widening the shared
 * type would change endpoints that never asked for it.
 */
export type AtomUsageWindow = '7d' | '30d' | '90d';

const WINDOW_DAYS: Readonly<Record<AtomUsageWindow, number>> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
};

/**
 * The API's default is not the screen's default. A workspace with no serve data
 * has an entirely uncited list, so `leastUsed` would greet a new user with a
 * page saying everything they own is dead. The client sends `sort` explicitly;
 * the default exists so a missing param cannot 400 a page render.
 */
export type AtomUsageSort = 'leastUsed' | 'mostUsed' | 'recentlyUsed';

export interface AtomUsageRow {
  readonly atomId: string;
  /**
   * Every serve of this atom in the window.
   *
   * Counted over all serves, not just those in sessions that later filed a
   * citation report: a session that reported nothing is a gap in the return leg,
   * but the serve still happened. Always-on atoms stay out of this payload (see
   * {@link getAtomUsage}), so the screen renders them as always sent rather than
   * a number no reading supports.
   */
  readonly served: number;
  /**
   * The serves that were eligible to be cited, and so the denominator `cited`
   * belongs over. Sent beside `cited` so the screen can render a pair
   * (`3 of 51`) instead of a bare count against `served`.
   */
  readonly citableServed: number;
  /** Of the citable serves, the ones the agent actually cited. */
  readonly cited: number;
  /**
   * `cited / citableServed`. Null when nothing was citable: a rate over an
   * empty denominator is not zero, it is unanswerable, and `0` here would be
   * read as *nobody used this*.
   */
  readonly citeRate: number | null;
  /** Max `occurredAt` over cited rows. Null means "served, never used". */
  readonly lastUsedAt: Date | null;
  readonly label: string;
  readonly kind: ResolvedSessionAtom['kind'];
  readonly entityId: string | null;
  readonly status: string | null;
}

/**
 * Whether a `Least used` ranking means anything here yet.
 *
 * The screen defaults to `Recently added` until this says `ready`, because a
 * workspace with no serve data has an entirely uncited list.
 *
 * It counts days with sessions, not elapsed days: a workspace that installed and
 * went quiet for a month has no data, and an elapsed-time check would flip it
 * into a page of zeroes. It is not windowed, because a 7d window can never
 * contain 30 days.
 */
export interface AtomUsageReadiness {
  /** Distinct UTC calendar days on which this workspace recorded any observation. */
  readonly daysWithSessions: number;
  readonly readyAfterDays: number;
  /** `daysWithSessions >= readyAfterDays`. The client keys its default sort off this. */
  readonly ready: boolean;
}

/** Readiness threshold. A constant so the screen's copy and this cannot drift. */
export const READY_AFTER_DAYS = 30;

interface AtomUsage {
  readonly window: AtomUsageWindow;
  readonly windowStart: Date;
  readonly windowEnd: Date;
  /** Non-null when the caller split by surface. */
  readonly surface: string | null;
  readonly sort: AtomUsageSort;
  /**
   * When the numbers were last written, not "now". `CitationObservation`
   * has no HTTP writer; the only producer is the leader-locked nightly job at
   * `35 4 * * *`, so these are up to 24h stale by design and the screen renders
   * this rather than implying live counts. Null when the window holds no rows.
   */
  readonly asOf: Date | null;
  readonly readiness: AtomUsageReadiness;
  readonly rows: readonly AtomUsageRow[];
  /** Atoms matching the window after every exclusion, before the bound and page. */
  readonly total: number;
  /** True when `total` exceeded `MAX_ATOM_ROWS` and the tail was dropped. */
  readonly truncated: boolean;
  /**
   * Every exclusion is reported rather than silently applied, so each one is
   * auditable. `citation_observations` stores `alwaysOn` for the same reason
   * instead of filtering at write time.
   */
  readonly excluded: {
    /** Left out of the payload entirely - these atoms carry no row at all. */
    readonly alwaysOnObservations: number;
    /**
     * Left out of the cite denominator, not out of `served`. A reader can
     * check this as the difference between the two columns.
     */
    readonly nonCitingSessionObservations: number;
  };
}

interface AtomUsageOptions {
  /**
   * The Spaces this caller reaches. Required: the row labels come from
   * `resolveAtoms`, whose convention label is the full rule body, and an
   * optional filter is one a caller forgets, which fails open.
   */
  readonly readableSpaceIds: string[];
  readonly window?: AtomUsageWindow;
  readonly sort?: AtomUsageSort;
  readonly surface?: string | null;
  readonly limit?: number;
  readonly offset?: number;
  /** Injectable for tests; defaults to wall clock. */
  readonly now?: Date;
}

/**
 * Bounds atoms after filtering and sorting, not raw observation rows. A caller
 * can then tell a quiet workspace from a truncated read: exceeding this sets
 * `truncated` rather than shrinking the sample in silence.
 */
export const MAX_ATOM_ROWS = 10_000;

const MAX_PAGE_SIZE = 200;
const DEFAULT_PAGE_SIZE = 50;

const clampPageSize = (limit: number | undefined): number => {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_PAGE_SIZE;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_PAGE_SIZE);
};

const clampOffset = (offset: number | undefined): number => {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(Math.trunc(offset), 0);
};

/** One atom's counts, before labels are resolved. */
interface RankedAtom {
  readonly atomId: string;
  readonly served: number;
  readonly citableServed: number;
  readonly cited: number;
  readonly citeRate: number | null;
  readonly lastUsedAt: Date | null;
}

const compareBySort = (
  sort: AtomUsageSort
): ((a: RankedAtom, b: RankedAtom) => number) => {
  switch (sort) {
    // The dead-weight ranking. Served a lot and cited never is the deadest
    // thing on the page, so the served count breaks the tie descending. It uses
    // `citableServed`, not `served`: only a serve in a session that could have
    // cited supports "this was shown and changed nothing".
    case 'leastUsed':
      return (a, b) =>
        a.cited - b.cited ||
        b.citableServed - a.citableServed ||
        a.atomId.localeCompare(b.atomId);
    case 'mostUsed':
      return (a, b) =>
        b.cited - a.cited ||
        (b.citeRate ?? -1) - (a.citeRate ?? -1) ||
        a.atomId.localeCompare(b.atomId);
    // Never-cited atoms have no `lastUsedAt` at all; they sort last rather than
    // reading as "used at the epoch".
    case 'recentlyUsed':
      return (a, b) => {
        const at = a.lastUsedAt?.getTime() ?? null;
        const bt = b.lastUsedAt?.getTime() ?? null;
        if (at === null && bt === null) return a.atomId.localeCompare(b.atomId);
        if (at === null) return 1;
        if (bt === null) return -1;
        return bt - at || a.atomId.localeCompare(b.atomId);
      };
  }
};

/**
 * Per-atom served/cited/last-used over a window, with every exclusion applied in
 * the database and reported in the payload.
 *
 * Three exclusions apply, two to the whole payload and one to a single column:
 *
 *  1. `alwaysOn: false`, payload-wide. A standing directive is served on every
 *     in-scope session by design, so counted normally every always-on rule would
 *     rank as the deadest weight on the page. Such an atom is absent from `rows`,
 *     which lets the screen say "always sent" instead of guessing at a number.
 *  2. Personal preferences are not excluded. The personal tier is deprecated, so
 *     those rules are workspace knowledge and are measured like everything else.
 *  3. `sessionCitedAny: true`, the cite denominator only. A session that cited
 *     nothing is evidence about agent attention, not relevance, so leaving it in
 *     a citation rate would depress every rule uniformly. The serve still
 *     happened, so `served` counts it and `citableServed` does not; the payload
 *     carries both so a reader can see the gap.
 *
 * Labels resolve through `resolveAtoms`, not through a `KgAtom` join. `kg_atoms.body`
 * holds the full verbatim entry, so joining it would publish the text of every
 * personal preference to anyone in the workspace. `resolveAtoms` already excludes
 * `PREFERENCE` kinds for that reason, so if the filter ever misses one the
 * resolver still refuses to emit its body.
 */
export async function getAtomUsage(
  prisma: PrismaClient,
  workspaceId: string,
  options: AtomUsageOptions
): Promise<AtomUsage> {
  const window = options.window ?? '7d';
  const sort = options.sort ?? 'leastUsed';
  const surface = options.surface ?? null;
  const limit = clampPageSize(options.limit);
  const offset = clampOffset(options.offset);

  const windowEnd = options.now ?? new Date();
  const windowStart = new Date(
    windowEnd.getTime() - WINDOW_DAYS[window] * 24 * 60 * 60 * 1000
  );

  const base = {
    workspaceId,
    occurredAt: { gte: windowStart, lte: windowEnd },
    ...(surface ? { surface } : {}),
  };
  // The two exclusions apply per column:
  //  - `servedWhere` drops only the always-on rows. A serve whose session never
  //    filed a report still happened.
  //  - `fit` also keeps only sessions that cited something, because it is the
  //    denominator of a citation rate.
  // Both are plain columns on `citation_observations`, so the filter runs in the
  // query, before any bound.
  const servedWhere = { ...base, alwaysOn: false };
  const fit = { ...servedWhere, sessionCitedAny: true };

  // Grouped reads, all served by `@@index([workspaceId, occurredAt])`. Separate
  // `groupBy`s rather than one `$queryRaw` with `COUNT(*) FILTER (WHERE cited)`:
  // Prisma cannot express a conditional count in a single `groupBy`, and raw SQL
  // would cost type-check coverage for no gain.
  const [servedGroups, citableGroups, citedGroups, baseGroups, readinessRows] =
    await Promise.all([
      prisma.citationObservation.groupBy({
        by: ['atomId'],
        where: servedWhere,
        _count: { _all: true },
      }),
      prisma.citationObservation.groupBy({
        by: ['atomId'],
        where: fit,
        _count: { _all: true },
      }),
      prisma.citationObservation.groupBy({
        by: ['atomId'],
        where: { ...fit, cited: true },
        _count: { _all: true },
        _max: { occurredAt: true },
      }),
      // Over `base`, not `fit`: the exclusion counts describe what was left
      // out, and `asOf` is a property of the nightly pipeline, not of the fit.
      prisma.citationObservation.groupBy({
        by: ['alwaysOn', 'sessionCitedAny'],
        where: base,
        _count: { _all: true },
        _max: { observedAt: true },
      }),
      // Readiness signal. Raw SQL because Prisma cannot group by a truncated
      // date. `tsc` cannot see through the string, so
      // `__tests__/architecture/raw-sql-identifiers.test.ts` diffs every quoted
      // identifier below against `schema.prisma`.
      //
      // `::int` is load-bearing: Postgres `COUNT` returns bigint, which Prisma
      // hands back as `BigInt` and `JSON.stringify` then throws on.
      prisma.$queryRaw<{ days: number }[]>`
        SELECT COUNT(DISTINCT DATE_TRUNC('day', "occurredAt"))::int AS days
        FROM "citation_observations"
        WHERE "workspaceId" = ${workspaceId}
      `,
    ]);

  const daysWithSessions = readinessRows[0]?.days ?? 0;

  let alwaysOnObservations = 0;
  let nonCitingSessionObservations = 0;
  let asOf: Date | null = null;
  for (const group of baseGroups) {
    if (group.alwaysOn) alwaysOnObservations += group._count._all;
    else if (!group.sessionCitedAny)
      nonCitingSessionObservations += group._count._all;

    const observedAt = group._max.observedAt;
    if (observedAt && (asOf === null || observedAt > asOf)) asOf = observedAt;
  }

  const citableById = new Map(
    citableGroups.map((g) => [g.atomId, g._count._all])
  );
  const citedById = new Map(citedGroups.map((g) => [g.atomId, g._count._all]));
  const lastUsedById = new Map(
    citedGroups.map((g) => [g.atomId, g._max.occurredAt])
  );

  // `citableGroups` ⊆ `servedGroups` (same WHERE plus `sessionCitedAny`) and
  // `citedGroups` ⊆ `citableGroups` (plus `cited`), so driving off served can
  // never drop a citable or a cited atom.
  const ranked: RankedAtom[] = [];
  for (const group of servedGroups) {
    const citableServed = citableById.get(group.atomId) ?? 0;
    const cited = citedById.get(group.atomId) ?? 0;
    ranked.push({
      atomId: group.atomId,
      served: group._count._all,
      citableServed,
      cited,
      // Null, not zero, when nothing was citable - the atom was served only
      // in sessions that filed no report, so there is no rate to state.
      citeRate: citableServed > 0 ? cited / citableServed : null,
      lastUsedAt: lastUsedById.get(group.atomId) ?? null,
    });
  }

  ranked.sort(compareBySort(sort));

  const total = ranked.length;
  const truncated = total > MAX_ATOM_ROWS;
  // Sort first, then bound: a bound applied before the sort would return an
  // arbitrary slice under the heading the caller asked for.
  const bounded = truncated ? ranked.slice(0, MAX_ATOM_ROWS) : ranked;
  const page = bounded.slice(offset, offset + limit);

  // Only the page is labelled: resolving the whole window would be a fan-out
  // over rows nobody is about to render.
  const resolved = await resolveAtoms(
    prisma,
    workspaceId,
    page.map((row) => row.atomId),
    options.readableSpaceIds
  );
  const labels = new Map(resolved.map((atom) => [atom.atomId, atom]));

  return {
    window,
    windowStart,
    windowEnd,
    surface,
    sort,
    asOf,
    readiness: {
      daysWithSessions,
      readyAfterDays: READY_AFTER_DAYS,
      ready: daysWithSessions >= READY_AFTER_DAYS,
    },
    rows: page.map((row): AtomUsageRow => {
      const label = labels.get(row.atomId);
      return {
        ...row,
        label: label?.label ?? 'Unknown atom',
        kind: label?.kind ?? 'UNKNOWN',
        entityId: label?.entityId ?? null,
        status: label?.status ?? null,
      };
    }),
    total,
    truncated,
    excluded: {
      alwaysOnObservations,
      nonCitingSessionObservations,
    },
  };
}
