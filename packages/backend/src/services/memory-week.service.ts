// The memory meter's last 7 days, day by day, for the line on Home. Each
// count reads the same record the meter's totals read:
//
//   - Chats: agent sessions Harbor sent rules into that day (served sets).
//     A chat Harbor sent nothing is not counted, so this is "chats Harbor was
//     in", not every chat the person had.
//   - Rules delivered: rules (conventions) put into an agent session's
//     context, one per rule per send. Facts and the person's preferences are
//     not rules here, and always-on rules are counted like any other.
//   - Mistakes stopped: guard fires refused (Block) or held (Hold), as the
//     meter's "Mistakes blocked" counts them.
//   - Corrections learned: the viewer's own captures (not undone) and
//     preferences, as the meter counts them.
//
// Days are the viewer's calendar days, from the UTC offset the app sends.
// Tokens are not here: they live in each agent's own transcript on the
// machine, which the app reads.
//
// Reads only.

import { type PrismaClient } from '@prisma/client';

import { CONVENTION_ATOM_PREFIX } from '@/lib/kg/atom-keys';
import { effectiveModeIn } from '@/services/memory-meter.service';
import { readServedWindow } from '@/services/served-window.service';

export const MEMORY_WEEK_DAYS = 7;
/** The widest UTC offset a clock has, in minutes (UTC+14). */
export const MAX_UTC_OFFSET_MINUTES = 14 * 60;

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const UNDONE_DISCARDS = ['user', 'revoked'];

export interface MemoryWeekDay {
  /** The viewer's calendar day, `YYYY-MM-DD`. */
  readonly date: string;
  readonly chats: number;
  readonly rulesDelivered: number;
  readonly mistakesStopped: number;
  readonly correctionsLearned: number;
}

export interface MemoryWeek {
  readonly asOf: string;
  /** Oldest first, today last. */
  readonly days: readonly MemoryWeekDay[];
  /** The served read hit its cap, so chats and rules may be low. */
  readonly truncated: boolean;
}

export interface MemoryWeekOptions {
  readonly userId: string;
  readonly readableSpaceIds: string[];
  /**
   * Minutes to add to UTC for the viewer's clock (UTC+2 is 120). The
   * opposite sign of `Date.getTimezoneOffset()`.
   */
  readonly utcOffsetMinutes?: number;
  readonly now?: Date;
}

type WeekDb = PrismaClient;

/** `YYYY-MM-DD` of an instant on a clock `offset` minutes from UTC. */
export function localDate(at: Date, offsetMinutes: number): string {
  return new Date(at.getTime() + offsetMinutes * MINUTE_MS)
    .toISOString()
    .slice(0, 10);
}

/** The first instant of the viewer's day `daysBack` days before today. */
export function dayStart(
  now: Date,
  offsetMinutes: number,
  daysBack: number
): Date {
  const local = new Date(now.getTime() + offsetMinutes * MINUTE_MS);
  const midnight = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate()
  );
  return new Date(midnight - daysBack * DAY_MS - offsetMinutes * MINUTE_MS);
}

/** In-app and Slack Ask answer a person, not an agent session. */
const isAskSurface = (surface: string | null): boolean =>
  surface !== null && surface.endsWith('-ask');

/** The last 7 days of the meter, one row a day, for one viewer. */
export async function getMemoryWeek(
  prisma: WeekDb,
  workspaceId: string,
  options: MemoryWeekOptions
): Promise<MemoryWeek> {
  const now = options.now ?? new Date();
  const offset = Math.max(
    -MAX_UTC_OFFSET_MINUTES,
    Math.min(MAX_UTC_OFFSET_MINUTES, Math.round(options.utcOffsetMinutes ?? 0))
  );
  const since = dayStart(now, offset, MEMORY_WEEK_DAYS - 1);

  const days = new Map<
    string,
    {
      chats: Set<string>;
      rules: number;
      stops: number;
      learned: number;
    }
  >();
  const dates: string[] = [];
  for (let back = MEMORY_WEEK_DAYS - 1; back >= 0; back -= 1) {
    const date = localDate(dayStart(now, offset, back), offset);
    dates.push(date);
    days.set(date, { chats: new Set(), rules: 0, stops: 0, learned: 0 });
  }
  const dayOf = (at: Date) => days.get(localDate(at, offset));

  const createdAt = { gte: since, lte: now };
  const [served, fires, chunks, preferences] = await Promise.all([
    readServedWindow(prisma, {
      workspaceId,
      since,
      until: now,
      spaceIds: options.readableSpaceIds,
    }),
    prisma.guardrailFire.findMany({
      where: {
        workspaceId,
        firedAt: createdAt,
        exceptionReason: null,
        via: { not: 'leak' },
        AND: [
          {
            OR: [
              { spaceId: null },
              { spaceId: { in: options.readableSpaceIds } },
            ],
          },
          effectiveModeIn(['BLOCK', 'HOLD']),
        ],
      },
      select: { firedAt: true },
    }),
    prisma.stagedMemoryChunk.findMany({
      where: {
        workspaceId,
        userId: options.userId,
        createdAt,
        OR: [
          { discardMode: null },
          { discardMode: { notIn: UNDONE_DISCARDS } },
        ],
      },
      select: { createdAt: true },
    }),
    prisma.personalPreference.findMany({
      where: { workspaceId, userId: options.userId, createdAt },
      select: { createdAt: true },
    }),
  ]);

  for (const row of served.rows) {
    if (!row.sessionId || row.atomIds.length === 0) continue;
    if (row.blockChars === 0 || isAskSurface(row.surface)) continue;
    const rules = new Set(
      row.atomIds.filter((id) => id.startsWith(CONVENTION_ATOM_PREFIX))
    ).size;
    if (rules === 0) continue;
    const day = dayOf(row.occurredAt);
    if (!day) continue;
    day.chats.add(row.sessionId);
    day.rules += rules;
  }
  for (const fire of fires) {
    const day = dayOf(fire.firedAt);
    if (day) day.stops += 1;
  }
  for (const row of [...chunks, ...preferences]) {
    const day = dayOf(row.createdAt);
    if (day) day.learned += 1;
  }

  return {
    asOf: now.toISOString(),
    days: dates.map((date) => {
      const day = days.get(date)!;
      return {
        date,
        chats: day.chats.size,
        rulesDelivered: day.rules,
        mistakesStopped: day.stops,
        correctionsLearned: day.learned,
      };
    }),
    truncated: served.truncated,
  };
}
