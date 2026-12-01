import { PrismaClient } from '@prisma/client';

/**
 * Count the distinct chat sessions that were injected a given atom.
 *
 * Keyed by the bare session id: `SpawnInjectionLog.sessionId` stores the
 * suffixed spawn id (`chat-<uuid>#<n>-<rand>`, fresh per spawn), but a session
 * that resumes only knows its bare tab id. Counting on
 * `split_part("sessionId", '#', 1)` collapses every spawn of a tab to one
 * session. Get the key wrong and the count is 0 with no error.
 *
 * Bridge the raw `Convention.id` via `conventionAtomKey()` before calling: the
 * injection log stores `ka_conv_<id>`, never the raw id (see `atom-keys.ts`).
 *
 * Shared by the supersede propagator (blast-radius count at the stamp cap) and
 * `listRoutedConflicts` (projected impact shown to the owner before they
 * resolve, since `AtomConflict.affectedSessionCount` is only written after
 * supersession).
 */
export async function countSessionsForAtomKey(
  prisma: PrismaClient,
  workspaceId: string,
  atomKey: string
): Promise<number> {
  // Includes the CLI's sessions: the same UNION the propagator stamps from, so
  // the count an owner sees before resolving is the set that will be told.
  const rows = await prisma.$queryRaw<{ count: number }[]>`
    SELECT COUNT(*)::int AS count FROM (
      SELECT split_part("sessionId", '#', 1) AS "sessionId"
      FROM "spawn_injection_logs"
      WHERE "workspaceId" = ${workspaceId}
        AND "atomIds" @> ARRAY[${atomKey}]::text[]
      UNION
      SELECT split_part("sessionId", '#', 1) AS "sessionId"
      FROM "session_retrieval_logs"
      WHERE "workspaceId" = ${workspaceId}
        AND "sessionId" IS NOT NULL
        AND "atomIds" @> ARRAY[${atomKey}]::text[]
    ) AS served
  `;
  return rows[0]?.count ?? 0;
}

/**
 * The earliest date `session_citations` can answer about.
 *
 * A window opening before this is not data, it is a confident zero, because
 * nothing was recorded before the table existed.
 */
export const REPORTING_SESSIONS_FLOOR = new Date('2026-07-27T00:00:00.000Z');

/**
 * A count and the population it was counted over, or an honest refusal to say.
 *
 * There is no way to spell a measured zero you did not measure. A workspace
 * whose sessions have never reported gets `unmeasured`, and the screen renders
 * a dash with a reason rather than a `0 of 0` that reads as "nobody used this
 * rule".
 */
export type ReportingSessionFootprint =
  | { state: 'measured'; served: number; total: number }
  | { state: 'unmeasured' };

const UNMEASURED: ReportingSessionFootprint = { state: 'unmeasured' };

/**
 * How many reporting sessions were served each of these atoms, over the
 * population that could have been counted.
 *
 * It sits beside {@link countSessionsForAtomKey} because that helper counts
 * `spawn_injection_logs`, which only a client that spawns agents and posts
 * their injection logs writes. Without one that table is empty, so every number
 * sourced from it is structurally 0, and 0 there is not a measurement.
 * `session_citations` is durable, server-written, and covers the bare CLI
 * (`surface: 'HOOK_SCRAPE'`).
 *
 * The keys are bridged `ka_conv_<id>` keys. `servedAtomIds` holds bridged keys,
 * so passing a raw `Convention.id` returns 0 with no error. This is the mirror
 * of `recordAutoContradiction`, whose `incumbentAtomId` wants the raw id.
 * Bridge with `conventionAtomKey()` before calling.
 *
 * The denominator is "sessions that closed and reported", never "sessions". A
 * row is written only when the report carries information and the client can
 * prove it reads the current sentinel (`context-session.controller.ts`); the
 * drop paths increment `kg.citation.dropped` / `kg.citation.deferred`. The
 * clients that could not answer are the ones counted out, so the surface must
 * name the population it is quoting and never print this as "of N sessions".
 *
 * It takes a batch because a GIN index on the array cannot serve this query:
 * the denominator counts distinct sessions across the whole window, so every
 * in-window row is visited whatever the numerator asks. One pass answers every
 * key; N calls would re-scan the same window N times.
 */
export async function countReportingSessionsForKeys(
  prisma: PrismaClient,
  workspaceId: string,
  atomKeys: readonly string[],
  since: Date
): Promise<Map<string, ReportingSessionFootprint>> {
  const keys = [...new Set(atomKeys)];
  if (keys.length === 0) return new Map();

  const from =
    since < REPORTING_SESSIONS_FLOOR ? REPORTING_SESSIONS_FLOOR : since;

  const rows = await prisma.$queryRaw<
    { atom: string | null; served: number; total: number }[]
  >`
    WITH scoped AS (
      SELECT "sessionId", "servedAtomIds"
        FROM "session_citations"
       WHERE "workspaceId" = ${workspaceId}
         AND "occurredAt" >= ${from}
    ),
    total AS (SELECT COUNT(DISTINCT "sessionId")::int AS total FROM scoped)
    SELECT atom, COUNT(DISTINCT "sessionId")::int AS served, (SELECT total FROM total) AS total
      FROM scoped, unnest("servedAtomIds") AS atom
     WHERE atom = ANY(${keys}::text[])
     GROUP BY atom
    UNION ALL
    SELECT NULL AS atom, 0 AS served, (SELECT total FROM total) AS total
  `;

  // The `UNION ALL` row carries the denominator even when no key matched
  // anything, which separates "0 of 507" from "we did not look".
  const total = rows[0]?.total ?? 0;
  if (total === 0) return new Map(keys.map((k) => [k, UNMEASURED]));

  const servedByKey = new Map(
    rows.filter((r) => r.atom !== null).map((r) => [r.atom as string, r.served])
  );
  return new Map(
    keys.map((k) => [
      k,
      { state: 'measured', served: servedByKey.get(k) ?? 0, total } as const,
    ])
  );
}

/** {@link countReportingSessionsForKeys} for a single atom. */
export async function countReportingSessions(
  prisma: PrismaClient,
  workspaceId: string,
  atomKey: string,
  since: Date
): Promise<ReportingSessionFootprint> {
  const byKey = await countReportingSessionsForKeys(
    prisma,
    workspaceId,
    [atomKey],
    since
  );
  return byKey.get(atomKey) ?? UNMEASURED;
}
