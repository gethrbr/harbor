// The memory meter: does memory pay? Three counts over the last 7 and 30 days,
// each read from a record Harbor already keeps. Nothing is estimated.
//
//   - Rules repeated for you: a rule Harbor sent into an agent session after an
//     earlier session already had it, so nobody had to say it again. The same
//     `reused` count the Impact Overview shows (`impact-compute.ts`), over the
//     same deliveries, so Home and the meter never disagree.
//   - Mistakes blocked: guard stops, from `guardrail_fires`. A call the guard
//     refused (Block) or held for the person's OK (Hold), by the mode in force on
//     the machine. A call a person let through with `harbor allow-once` is not a
//     stop, nor a secret leak noted after the call ran; Observe and Warn only
//     note a call and never stop one.
//   - Corrections learned: what Harbor wrote down from the viewer's own sessions:
//     their staged captures (`staged_memory_chunks`, undone ones left out) and
//     their own preferences (`personal_preferences`, private to them).
//
// Scope. Rules repeated and mistakes blocked follow what the viewer may read,
// as Home and the Blocked commands page count them. Corrections learned are the
// viewer's own: a preference is private, so no one else's can be counted.
//
// Reads only.

import {
  type GuardrailMode,
  type Prisma,
  type PrismaClient,
} from '@prisma/client';

import { computeImpact } from '@/services/impact-compute';
import { loadImpactDeliveries } from '@/services/impact.service';

/** The two windows the meter shows, in days. */
export const MEMORY_METER_WINDOWS = [7, 30] as const;
export type MemoryMeterWindowDays = (typeof MEMORY_METER_WINDOWS)[number];

const DAY_MS = 24 * 60 * 60 * 1000;

/** A discard that means the person took it back, so nothing was learned. */
const UNDONE_DISCARDS = ['user', 'revoked'];

export interface MemoryMeterWindow {
  readonly days: MemoryMeterWindowDays;
  /** Rule deliveries to a later session than the rule's first one. */
  readonly rulesRepeated: number;
  readonly mistakesBlocked: {
    /** Refused outright (Block). */
    readonly denied: number;
    /** Held for the person's OK (Hold). */
    readonly asked: number;
  };
  readonly correctionsLearned: {
    /** Staged captures from the viewer's sessions, not undone. */
    readonly captures: number;
    /** The viewer's own preferences saved. */
    readonly preferences: number;
  };
}

export interface MemoryMeter {
  readonly asOf: string;
  readonly windows: readonly MemoryMeterWindow[];
  /** Oldest serve the repeat count reached, or null when there were none. */
  readonly trackingSince: string | null;
  /** The serve read hit its row cap, so the repeat count may be low. */
  readonly truncated: boolean;
}

export interface MemoryMeterOptions {
  readonly userId: string;
  readonly readableSpaceIds: string[];
  readonly now?: Date;
}

type MeterDb = Pick<
  PrismaClient,
  'guardrailFire' | 'stagedMemoryChunk' | 'personalPreference'
>;

/**
 * Where a fire's mode is `modes`: the machine's own weaker mode when it set
 * one (`localMode`), else the synced one. Exported for its test.
 */
export function effectiveModeIn(
  modes: GuardrailMode[]
): Prisma.GuardrailFireWhereInput {
  return {
    OR: [
      { localMode: null, mode: { in: modes } },
      { localMode: { in: modes } },
    ],
  };
}

/** Guard stops in the window: denied (Block) and asked (Hold). */
export async function countStops(
  db: MeterDb,
  workspaceId: string,
  readableSpaceIds: string[],
  since: Date,
  until: Date
): Promise<MemoryMeterWindow['mistakesBlocked']> {
  const base = {
    workspaceId,
    firedAt: { gte: since, lte: until },
    exceptionReason: null,
    // A leak is noted after the call ran: nothing was stopped.
    via: { not: 'leak' },
  };
  // A fire filed into no Space is workspace-wide; one in a Space follows that
  // Space's reach, as on the Blocked commands page.
  const reach = {
    OR: [{ spaceId: null }, { spaceId: { in: readableSpaceIds } }],
  };
  const [denied, asked] = await Promise.all([
    db.guardrailFire.count({
      where: { ...base, AND: [reach, effectiveModeIn(['BLOCK'])] },
    }),
    db.guardrailFire.count({
      where: { ...base, AND: [reach, effectiveModeIn(['HOLD'])] },
    }),
  ]);
  return { denied, asked };
}

/** The viewer's captures (not undone) and preferences saved in the window. */
export async function countLearned(
  db: MeterDb,
  workspaceId: string,
  userId: string,
  since: Date,
  until: Date
): Promise<MemoryMeterWindow['correctionsLearned']> {
  const createdAt = { gte: since, lte: until };
  const [captures, preferences] = await Promise.all([
    db.stagedMemoryChunk.count({
      where: {
        workspaceId,
        userId,
        createdAt,
        OR: [
          { discardMode: null },
          { discardMode: { notIn: UNDONE_DISCARDS } },
        ],
      },
    }),
    db.personalPreference.count({ where: { workspaceId, userId, createdAt } }),
  ]);
  return { captures, preferences };
}

/** The meter for one viewer in one workspace. */
export async function getMemoryMeter(
  prisma: PrismaClient,
  workspaceId: string,
  options: MemoryMeterOptions
): Promise<MemoryMeter> {
  const now = options.now ?? new Date();
  const loaded = await loadImpactDeliveries(prisma, workspaceId, {
    readableSpaceIds: options.readableSpaceIds,
    now,
  });

  const windows = await Promise.all(
    MEMORY_METER_WINDOWS.map(async (days): Promise<MemoryMeterWindow> => {
      const since = new Date(now.getTime() - days * DAY_MS);
      // Citations do not touch the repeat count, so none are read.
      const computed = computeImpact({
        now,
        windowDays: days,
        serves: loaded.serves,
        atoms: loaded.atoms,
        vendorBySession: loaded.vendorBySession,
        citedBySession: new Map(),
      });
      const [mistakesBlocked, correctionsLearned] = await Promise.all([
        countStops(prisma, workspaceId, options.readableSpaceIds, since, now),
        countLearned(prisma, workspaceId, options.userId, since, now),
      ]);
      return {
        days,
        rulesRepeated: computed.metrics.reused.value,
        mistakesBlocked,
        correctionsLearned,
      };
    })
  );

  return {
    asOf: now.toISOString(),
    windows,
    trackingSince: loaded.oldestServedAt?.toISOString() ?? null,
    truncated: loaded.truncated,
  };
}
