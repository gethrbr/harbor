// The nightly serve ledger: when did a rule last reach an agent, and over what
// period is that answer complete? The retirement setting archives rules on the
// first half, so the second half keeps it from archiving rules for downtime.
//
// It is a nightly roll-up so recall pays no row UPDATE on its hot path. Sources:
// `session_retrieval_logs` (live, prunes at 7 days) for freshness in one global
// pass, and `retrieval_query_samples` (180-day archive, indexed by
// `[workspaceId, occurredAt]`) for depth per workspace. The write is
// `GREATEST(existing, new)`, so a pass is idempotent. The one error this job can
// make is claiming coverage it lacks, so ambiguity resolves toward under-claiming.

import type { Prisma, PrismaClient } from '@prisma/client';

import { relationalIdsFromAtomKey } from '@/lib/kg/atom-keys';
import logger from '@/lib/utils/logger';
import { counter, gauge } from '@/lib/utils/metrics.util';

import { isSessionCaptureEnabled } from './session-retrieval-log.service';

/** A client, or a transaction, so the proof script can roll the whole run back. */
type ServeLedgerClient = PrismaClient | Prisma.TransactionClient;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How far back the ONE global read of the live table goes. Fixed rather than
 * derived from a watermark: this is the belt, sized to absorb a missed archiver
 * night plus a missed roll-up night plus commit skew, whatever any watermark
 * says.
 */
const LIVE_WINDOW_DAYS = 3;

/**
 * How far before `coveredThrough` the archive read starts.
 *
 * `occurredAt` defaults to Postgres `now()`, which is TRANSACTION START, and the
 * writes are fire-and-forget, so a row can carry a timestamp well before the
 * moment it becomes visible. An hour covers that skew; it does not cover a
 * missed night, which is the failure that actually happens. Two days does both,
 * and costs nothing because the write is a monotone max.
 */
const OVERLAP_DAYS = 2;

/**
 * How far behind the run the coverage CLAIM is held. The window read is
 * deliberately wider than the window claimed, so the claim stays true even on a
 * night the 04:50 archiver has not run.
 */
const CLAIM_LAG_DAYS = 1;

/**
 * Above this much watermark lag, ask the archive how deep it actually goes.
 *
 * Derived from `CLAIM_LAG_DAYS`: a healthy run writes `coveredThrough =
 * runStart - CLAIM_LAG_DAYS`, so by the next night it is `CLAIM_LAG_DAYS + 1`
 * days old. The extra day means a lagging watermark signals a missed night, not
 * cron jitter at the boundary.
 */
const GAP_PROBE_DAYS = CLAIM_LAG_DAYS + 2;

/**
 * How many days the 04:50 archiver may skip before the hole it left stops
 * counting as coverage.
 *
 * The archiver runs daily, so consecutive `archivedAt` days are one day apart
 * and a 2-day step is ordinary jitter (a late run either side of midnight). A
 * step WIDER than this is a stretch we have no record for, and the days before
 * it cannot be vouched for even though rows exist on both sides.
 */
const ARCHIVE_HOLE_TOLERANCE_DAYS = 2;

/** Rows per `unnest` statement. */
const WRITE_CHUNK = 1000;

/**
 * What this run concluded about one workspace. Reported for observability: a
 * ledger whose resets are invisible is a ledger nobody can audit.
 */
type ServeLedgerState =
  | 'first-sight'
  | 'steady'
  | 'steady-quiet'
  | 'gap-covered'
  | 'gap-partial'
  | 'gap-unmeasurable'
  | 'capture-resumed';

interface ServeLedgerWorkspaceResult {
  readonly workspaceId: string;
  readonly state: ServeLedgerState;
  readonly conventionsAdvanced: number;
  readonly memoriesAdvanced: number;
  readonly spacesAdvanced: number;
  readonly trackingSince: Date;
  readonly coveredThrough: Date;
}

export interface ServeLedgerRunSummary {
  readonly runStart: Date;
  /** True when capture was off: no `coveredThrough` moved anywhere. */
  readonly captureOff: boolean;
  /** True when capture read as off while live rows were still arriving. */
  readonly captureFlagContradiction: boolean;
  readonly workspaces: number;
  readonly processed: number;
  readonly failed: number;
  readonly conventionsAdvanced: number;
  readonly memoriesAdvanced: number;
  readonly spacesAdvanced: number;
  readonly results: readonly ServeLedgerWorkspaceResult[];
}

export interface ServeLedgerOptions {
  /** Stamped ONCE per run and passed everywhere, so one run has one clock. */
  readonly now?: Date;
  /**
   * Injectable because the proof script cannot mutate `process.env`: env is the
   * one piece of state a rolled-back transaction does not undo.
   */
  readonly captureEnabled?: boolean;
}

interface AtomServeRow {
  readonly workspace_id: string;
  readonly atom_id: string;
  readonly served_at: Date;
}

interface SpaceRecallRow {
  readonly workspace_id: string;
  readonly space_id: string;
  readonly recalled_at: Date;
}

/** id -> the latest serve seen for it in this run. */
type LatestById = Map<string, Date>;

function laterOf(a: Date, b: Date): Date {
  return a.getTime() >= b.getTime() ? a : b;
}

function keepLatest(into: LatestById, id: string, at: Date): void {
  const seen = into.get(id);
  if (seen === undefined || at.getTime() > seen.getTime()) into.set(id, at);
}

/**
 * Split a run's atom ids into the two relational keyspaces.
 *
 * Through `relationalIdsFromAtomKey` and never a `.replace()`: a bare slice maps
 * an UNPREFIXED id to itself, so a log row carrying a raw convention id would
 * stamp a real rule, and `ka_doc_` / `ka_run_` / memory-chunk atoms would stamp
 * whatever their suffix collided with.
 */
function splitAtoms(rows: readonly AtomServeRow[]): {
  conventions: LatestById;
  memories: LatestById;
} {
  const conventions: LatestById = new Map();
  const memories: LatestById = new Map();
  for (const row of rows) {
    const { conventionId, factId } = relationalIdsFromAtomKey(row.atom_id);
    if (conventionId) keepLatest(conventions, conventionId, row.served_at);
    if (factId) keepLatest(memories, factId, row.served_at);
  }
  return { conventions, memories };
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

/**
 * Advance one clock column for a batch of rows.
 *
 * - `AND "workspaceId" = ...` is a tenant fence: a log row naming a rule in
 *   another workspace must not stamp it.
 * - `GREATEST` ignores NULL in Postgres, so a never-served row takes the new value.
 * - The `<` predicate makes a re-run touch zero rows.
 * - Raw SQL, not `prisma.convention.update`, which would fire the outbox and
 *   manifest projection; being served is not an edit.
 * - Timestamps are ISO strings cast to `::timestamp[]`, matching `TIMESTAMP(3)`.
 */
async function advanceClocks(
  client: ServeLedgerClient,
  table: 'conventions' | 'team_memories',
  workspaceId: string,
  latest: LatestById
): Promise<number> {
  let advanced = 0;
  for (const batch of chunk([...latest.entries()], WRITE_CHUNK)) {
    const ids = batch.map(([id]) => id);
    const times = batch.map(([, at]) => at.toISOString());
    // One branch per table rather than an interpolated name: a table name is an
    // identifier, and `Prisma.sql` would put it beyond the reach of the
    // raw-SQL identifier guard that makes these strings safe to rename against.
    advanced +=
      table === 'conventions'
        ? await client.$executeRaw`
            UPDATE "conventions" AS c
            SET "lastServedAt" = GREATEST(c."lastServedAt", v.served_at)
            FROM unnest(${ids}::text[], ${times}::timestamp[]) AS v(id, served_at)
            WHERE c."id" = v.id
              AND c."workspaceId" = ${workspaceId}
              AND (c."lastServedAt" IS NULL OR c."lastServedAt" < v.served_at)
          `
        : await client.$executeRaw`
            UPDATE "team_memories" AS m
            SET "lastServedAt" = GREATEST(m."lastServedAt", v.served_at)
            FROM unnest(${ids}::text[], ${times}::timestamp[]) AS v(id, served_at)
            WHERE m."id" = v.id
              AND m."workspaceId" = ${workspaceId}
              AND (m."lastServedAt" IS NULL OR m."lastServedAt" < v.served_at)
          `;
  }
  return advanced;
}

/** The same, for Spaces. `"Space"` is one of the six models with no `@@map`. */
async function advanceSpaceClocks(
  client: ServeLedgerClient,
  workspaceId: string,
  latest: LatestById
): Promise<number> {
  let advanced = 0;
  for (const batch of chunk([...latest.entries()], WRITE_CHUNK)) {
    const ids = batch.map(([id]) => id);
    const times = batch.map(([, at]) => at.toISOString());
    advanced += await client.$executeRaw`
      UPDATE "Space" AS p
      SET "lastRecallAt" = GREATEST(p."lastRecallAt", v.recalled_at)
      FROM unnest(${ids}::text[], ${times}::timestamp[]) AS v(id, recalled_at)
      WHERE p."id" = v.id
        AND p."workspaceId" = ${workspaceId}
        AND (p."lastRecallAt" IS NULL OR p."lastRecallAt" < v.recalled_at)
    `;
  }
  return advanced;
}

/**
 * Capture is off: record that, claim nothing, and say so loudly.
 *
 * Handled once for the fleet, since `KG_SESSION_CAPTURE_ENABLED` is a process
 * env var. `coveredThrough` does not move, because silence proves nothing while
 * nothing records. `trackingSince` jumps to now, because the record restarts
 * here. `lastCaptureOffAt` is the durable marker: after weeks of capture off
 * and this job down, the archive would pass every gap check and the job would
 * claim coverage across a period nothing was recorded in.
 */
async function recordCaptureOff(
  client: ServeLedgerClient,
  runStart: Date
): Promise<boolean> {
  // Do not believe the flag without looking. If it reads off while rows are
  // still landing, the cron worker's env has drifted from the API pods'. Take
  // the off branch anyway - partial capture is not complete capture, so "not
  // measured" is the honest claim - but make the drift impossible to miss,
  // because the silent version of this wipes the fleet's `trackingSince` every
  // night and the sweep simply never fires.
  const since = new Date(runStart.getTime() - DAY_MS);
  const [{ live_rows: liveRows }] = await client.$queryRaw<
    { live_rows: number }[]
  >`
    SELECT count(*)::int AS live_rows
    FROM "session_retrieval_logs"
    WHERE "occurredAt" >= ${since.toISOString()}::timestamp
  `;

  const contradicted = liveRows > 0;
  if (contradicted) {
    counter('kg.serve_ledger.capture_flag_contradiction');
    logger.error(
      '[ServeLedger] KG_SESSION_CAPTURE_ENABLED reads false, but ' +
        `${liveRows} retrieval row(s) landed in the last 24h. This process's ` +
        'env disagrees with the one serving traffic; tracking is being reset ' +
        'fleet-wide every run until they agree.'
    );
  }

  await client.serveTracking.updateMany({
    data: { trackingSince: runStart, lastCaptureOffAt: runStart },
  });
  counter('kg.serve_ledger.capture_off');
  logger.warn(
    '[ServeLedger] Capture disabled: no coverage claimed, tracking reset.'
  );
  return contradicted;
}

/**
 * Roll up every serve recorded since each workspace was last covered.
 *
 * @param client a Prisma client, or a transaction for the proof script.
 */
export async function rollUpServeLedger(
  client: ServeLedgerClient,
  opts: ServeLedgerOptions = {}
): Promise<ServeLedgerRunSummary> {
  const runStart = opts.now ?? new Date();
  const captureEnabled = opts.captureEnabled ?? isSessionCaptureEnabled();

  const empty = {
    runStart,
    workspaces: 0,
    processed: 0,
    failed: 0,
    conventionsAdvanced: 0,
    memoriesAdvanced: 0,
    spacesAdvanced: 0,
    results: [],
  } as const;

  if (!captureEnabled) {
    const captureFlagContradiction = await recordCaptureOff(client, runStart);
    return { ...empty, captureOff: true, captureFlagContradiction };
  }

  // ── One global read of the live table ──────────────────────────────────────
  // Global because `session_retrieval_logs` is indexed on `occurredAt` alone -
  // there is no `[workspaceId, occurredAt]` - so a per-workspace scan of it has
  // no index to use. Postgres does the fan-out and the max, so what crosses the
  // wire is distinct atoms, not rows.
  const liveSince = new Date(runStart.getTime() - LIVE_WINDOW_DAYS * DAY_MS);
  const liveAtoms = await client.$queryRaw<AtomServeRow[]>`
    SELECT l."workspaceId" AS workspace_id,
           a.atom_id AS atom_id,
           max(l."occurredAt") AS served_at
    FROM "session_retrieval_logs" l
    CROSS JOIN LATERAL unnest(l."atomIds") AS a(atom_id)
    WHERE l."occurredAt" >= ${liveSince.toISOString()}::timestamp
    GROUP BY 1, 2
  `;
  // No `unnest` here, deliberately: the rows that matter most for a Space are
  // the ones with an EMPTY `atomIds` and a `spaceId`. A recall that resolved
  // to a Space and matched nothing still proves the Space was worked in, and
  // `CROSS JOIN LATERAL unnest('{}')` would drop exactly those rows.
  const liveSpaces = await client.$queryRaw<SpaceRecallRow[]>`
    SELECT l."workspaceId" AS workspace_id,
           l."spaceId" AS space_id,
           max(l."occurredAt") AS recalled_at
    FROM "session_retrieval_logs" l
    WHERE l."occurredAt" >= ${liveSince.toISOString()}::timestamp
      AND l."spaceId" IS NOT NULL
    GROUP BY 1, 2
  `;

  const liveAtomsByWorkspace = new Map<string, AtomServeRow[]>();
  for (const row of liveAtoms) {
    const bucket = liveAtomsByWorkspace.get(row.workspace_id);
    if (bucket) bucket.push(row);
    else liveAtomsByWorkspace.set(row.workspace_id, [row]);
  }
  const liveSpacesByWorkspace = new Map<string, SpaceRecallRow[]>();
  for (const row of liveSpaces) {
    const bucket = liveSpacesByWorkspace.get(row.workspace_id);
    if (bucket) bucket.push(row);
    else liveSpacesByWorkspace.set(row.workspace_id, [row]);
  }

  // Every workspace, not only the ones with traffic: "we looked and there was
  // nothing" is coverage, and driving off returned rows would make a quiet
  // workspace look unmeasured.
  const workspaces = await client.workspace.findMany({ select: { id: true } });
  const trackingRows = await client.serveTracking.findMany();
  const trackingByWorkspace = new Map(
    trackingRows.map((row) => [row.workspaceId, row])
  );

  const results: ServeLedgerWorkspaceResult[] = [];
  let failed = 0;
  let conventionsAdvanced = 0;
  let memoriesAdvanced = 0;
  let spacesAdvanced = 0;

  for (const { id: workspaceId } of workspaces) {
    try {
      const result = await rollUpWorkspace(client, {
        workspaceId,
        runStart,
        tracking: trackingByWorkspace.get(workspaceId) ?? null,
        liveAtoms: liveAtomsByWorkspace.get(workspaceId) ?? [],
        liveSpaces: liveSpacesByWorkspace.get(workspaceId) ?? [],
      });
      results.push(result);
      conventionsAdvanced += result.conventionsAdvanced;
      memoriesAdvanced += result.memoriesAdvanced;
      spacesAdvanced += result.spacesAdvanced;
    } catch (error) {
      failed += 1;
      counter('kg.serve_ledger.errors', {
        workspaceId,
        errorCode: 'job-level',
      });
      logger.error('[ServeLedger] Per-workspace roll-up failed', {
        workspaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  return {
    runStart,
    captureOff: false,
    captureFlagContradiction: false,
    workspaces: workspaces.length,
    processed: results.length,
    failed,
    conventionsAdvanced,
    memoriesAdvanced,
    spacesAdvanced,
    results,
  };
}

interface WorkspaceRunInput {
  readonly workspaceId: string;
  readonly runStart: Date;
  readonly tracking: {
    trackingSince: Date;
    coveredThrough: Date;
    lastCaptureOffAt: Date | null;
  } | null;
  readonly liveAtoms: readonly AtomServeRow[];
  readonly liveSpaces: readonly SpaceRecallRow[];
}

async function rollUpWorkspace(
  client: ServeLedgerClient,
  input: WorkspaceRunInput
): Promise<ServeLedgerWorkspaceResult> {
  const { workspaceId, runStart, tracking, liveAtoms, liveSpaces } = input;
  const coveredThrough = new Date(runStart.getTime() - CLAIM_LAG_DAYS * DAY_MS);

  // ── Decide what this workspace can honestly claim ─────────────────────────
  let state: ServeLedgerState;
  let trackingSince: Date;
  let readFrom: Date;

  const lagging =
    tracking !== null &&
    tracking.coveredThrough.getTime() <
      runStart.getTime() - GAP_PROBE_DAYS * DAY_MS;

  if (tracking === null || lagging) {
    // The archive's real depth for this workspace, which is the only bound that
    // means anything. A fixed "6 days" would be the live table's prune horizon,
    // and this job does not read the live table that far back.
    const depth = await archiveDepth(client, workspaceId);

    if (tracking === null) {
      state = 'first-sight';
      trackingSince = depth?.coverageFrom ?? runStart;
      readFrom = depth?.readFrom ?? runStart;
    } else if (depth === null) {
      // Nothing in the archive at all, so nothing can vouch for the gap.
      state = 'gap-unmeasurable';
      trackingSince = runStart;
      readFrom = runStart;
    } else if (
      depth.coverageFrom.getTime() <= tracking.coveredThrough.getTime()
    ) {
      state = 'gap-covered';
      trackingSince = tracking.trackingSince;
      readFrom = new Date(
        tracking.coveredThrough.getTime() - OVERLAP_DAYS * DAY_MS
      );
    } else {
      // A hole the archive starts after. Claim from where the archive can vouch
      // rather than from `now`: that history is real and available, and throwing
      // it away would cost the retirement setting weeks of window for no safety. Read from
      // further back than we claim, because a serve we can see but not vouch for
      // is still a serve.
      state = 'gap-partial';
      trackingSince = laterOf(tracking.trackingSince, depth.coverageFrom);
      readFrom = depth.readFrom;
    }
  } else {
    // Steady. Nothing resets here: a quiet workspace is the one we most need to
    // say "we were watching and nothing happened" about. The reset fires on
    // roll-up downtime, never on workspace quiet.
    const quiet = liveAtoms.length === 0 && liveSpaces.length === 0;
    state = quiet ? 'steady-quiet' : 'steady';
    trackingSince = tracking.trackingSince;
    readFrom = new Date(
      tracking.coveredThrough.getTime() - OVERLAP_DAYS * DAY_MS
    );
  }

  // Capture came back since the last run. Re-open the window at now rather than
  // at the marker: capture returned at some unknown point in between, so the
  // only honest claim is the later one.
  if (tracking?.lastCaptureOffAt) {
    state = 'capture-resumed';
    trackingSince = runStart;
  }

  // Forward-only, always. Every path above either keeps the existing value or
  // moves it later, and this makes that a property of the function rather than
  // a property of nine branches staying correct.
  if (tracking) trackingSince = laterOf(tracking.trackingSince, trackingSince);

  // ── Read the archive for depth, merge the live slice on top ───────────────
  const archived = await archivedServes(client, workspaceId, readFrom);
  const { conventions, memories } = splitAtoms([
    ...archived.atoms,
    ...liveAtoms,
  ]);
  const spaces: LatestById = new Map();
  for (const row of [...archived.spaces, ...liveSpaces]) {
    keepLatest(spaces, row.space_id, row.recalled_at);
  }

  // ── Write the clocks, THEN the claim ──────────────────────────────────────
  // Order matters: the watermark is written last and inside this try, so a
  // workspace whose update throws keeps its old `coveredThrough` and is rolled
  // up again tomorrow instead of being recorded as covered.
  const conventionsAdvanced = await advanceClocks(
    client,
    'conventions',
    workspaceId,
    conventions
  );
  const memoriesAdvanced = await advanceClocks(
    client,
    'team_memories',
    workspaceId,
    memories
  );
  const spacesAdvanced = await advanceSpaceClocks(client, workspaceId, spaces);

  await client.serveTracking.upsert({
    where: { workspaceId },
    create: { workspaceId, trackingSince, coveredThrough },
    update: { trackingSince, coveredThrough, lastCaptureOffAt: null },
  });

  if (conventionsAdvanced > 0) {
    counter(
      'kg.serve_ledger.advanced',
      { workspaceId, kind: 'convention' },
      conventionsAdvanced
    );
  }
  if (memoriesAdvanced > 0) {
    counter(
      'kg.serve_ledger.advanced',
      { workspaceId, kind: 'memory' },
      memoriesAdvanced
    );
  }
  if (spacesAdvanced > 0) {
    counter(
      'kg.serve_ledger.advanced',
      { workspaceId, kind: 'project' },
      spacesAdvanced
    );
  }
  if (state !== 'steady' && state !== 'steady-quiet') {
    counter('kg.serve_ledger.tracking_reset', { workspaceId, state });
  }
  // How much window a reader has to work with, without opening the table.
  gauge(
    'kg.serve_ledger.window_days',
    Math.max(0, (coveredThrough.getTime() - trackingSince.getTime()) / DAY_MS),
    { workspaceId }
  );

  return {
    workspaceId,
    state,
    conventionsAdvanced,
    memoriesAdvanced,
    spacesAdvanced,
    trackingSince,
    coveredThrough,
  };
}

/**
 * Two dates out of one index-only row: how far back we can read, and how far
 * back we can claim coverage.
 *
 * `readFrom` is `min(occurredAt)`, deliberately generous: over-reading serves is
 * free, under-reading retires live rules. `coverageFrom` is
 * `GREATEST(min(occurredAt), min(archivedAt), <start of the unbroken archiver
 * run>)`: `archivedAt` proves when we were watching, so a backdated row cannot
 * claim coverage, and the third term skips past the last archiver gap wider
 * than `ARCHIVE_HOLE_TOLERANCE_DAYS`. `lag()` cannot see an outage still open;
 * that needs a fleet-wide archiver heartbeat.
 */
async function archiveDepth(
  client: ServeLedgerClient,
  workspaceId: string
): Promise<{ readFrom: Date; coverageFrom: Date } | null> {
  const [row] = await client.$queryRaw<
    { read_from: Date | null; coverage_from: Date | null }[]
  >`
    WITH archived_days AS (
      SELECT DISTINCT date_trunc('day', s."archivedAt") AS day
      FROM "retrieval_query_samples" s
      WHERE s."workspaceId" = ${workspaceId}
    ),
    holes AS (
      SELECT day,
             day - lag(day) OVER (ORDER BY day) AS since_previous
      FROM archived_days
    ),
    -- The first day of the CONTINUOUS run that reaches today. NULL when the
    -- archiver never skipped more than the tolerance, in which case the whole
    -- series is continuous and min(archivedAt) is the honest answer.
    -- (No backticks in here: this string is a template literal.)
    continuous_from AS (
      SELECT max(day) AS day
      FROM holes
      WHERE since_previous > make_interval(days => ${ARCHIVE_HOLE_TOLERANCE_DAYS}::int)
    )
    SELECT min(s."occurredAt") AS read_from,
           GREATEST(
             min(s."occurredAt"),
             min(s."archivedAt"),
             (SELECT day FROM continuous_from)
           ) AS coverage_from
    FROM "retrieval_query_samples" s
    WHERE s."workspaceId" = ${workspaceId}
  `;
  if (!row?.read_from || !row.coverage_from) return null;
  return { readFrom: row.read_from, coverageFrom: row.coverage_from };
}

/** The archive read, per workspace, served by `[workspaceId, occurredAt]`. */
async function archivedServes(
  client: ServeLedgerClient,
  workspaceId: string,
  readFrom: Date
): Promise<{ atoms: AtomServeRow[]; spaces: SpaceRecallRow[] }> {
  const from = readFrom.toISOString();
  const atoms = await client.$queryRaw<AtomServeRow[]>`
    SELECT s."workspaceId" AS workspace_id,
           a.atom_id AS atom_id,
           max(s."occurredAt") AS served_at
    FROM "retrieval_query_samples" s
    CROSS JOIN LATERAL unnest(s."atomIds") AS a(atom_id)
    WHERE s."workspaceId" = ${workspaceId}
      AND s."occurredAt" >= ${from}::timestamp
    GROUP BY 1, 2
  `;
  const spaces = await client.$queryRaw<SpaceRecallRow[]>`
    SELECT s."workspaceId" AS workspace_id,
           s."spaceId" AS space_id,
           max(s."occurredAt") AS recalled_at
    FROM "retrieval_query_samples" s
    WHERE s."workspaceId" = ${workspaceId}
      AND s."occurredAt" >= ${from}::timestamp
      AND s."spaceId" IS NOT NULL
    GROUP BY 1, 2
  `;
  return { atoms, spaces };
}
