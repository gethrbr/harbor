import { ConflictResolution } from '@prisma/client';

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';

/**
 * The burst limit. A newer rule takes an
 * older one's place with nobody asked (`mayReplaceAsTeamMember`), so what
 * stops one poisoned session from rewriting the workspace's rules is a cap on how
 * many live rules one person's captures may retire in an hour, and one on the
 * whole workspace. Past either, the pair waits for a person under `burst`,
 * and the sweep leaves it there: a flood is the signal a person should see.
 *
 * Counted from the settles themselves (`basis.newestWins`, written by
 * `settledBasis` with the newer rule's author as `resolvedById`), so there is
 * no counter to keep in step. Two captures racing can each read the count
 * before the other writes and go one over; that is accepted, as the cap is a
 * tripwire, not a quota.
 */

const WINDOW_MS = 60 * 60 * 1000;

/** Per person, per hour. Env `KG_NEWEST_WINS_BURST` overrides. */
export const DEFAULT_PER_PERSON = 5;
/** Per workspace, per hour. Env `KG_NEWEST_WINS_BURST_WORKSPACE` overrides. */
export const DEFAULT_PER_WORKSPACE = 20;

function limitFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Whether this person's capture may retire one more live rule now. Read at
 * call time, so a test or an operator can move the limits without a restart.
 * Never throws; a failed count is a no, and the pair waits for a person.
 */
export async function newestWinsBudgetLeft(
  workspaceId: string,
  userId: string,
  now: Date = new Date()
): Promise<boolean> {
  const perPerson = limitFromEnv('KG_NEWEST_WINS_BURST', DEFAULT_PER_PERSON);
  const perWorkspace = limitFromEnv(
    'KG_NEWEST_WINS_BURST_WORKSPACE',
    DEFAULT_PER_WORKSPACE
  );
  const since = new Date(now.getTime() - WINDOW_MS);
  const settledByNewestWins = {
    workspaceId,
    resolution: ConflictResolution.KEEP_CHALLENGER,
    resolvedAt: { gte: since },
    basis: { path: ['newestWins'], equals: true },
  };
  try {
    const [byPerson, byWorkspace] = await Promise.all([
      prisma.atomConflict.count({
        where: { ...settledByNewestWins, resolvedById: userId },
      }),
      prisma.atomConflict.count({ where: settledByNewestWins }),
    ]);
    return byPerson < perPerson && byWorkspace < perWorkspace;
  } catch (error) {
    logger.warn('[capture] could not count recent replacements; held', {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
