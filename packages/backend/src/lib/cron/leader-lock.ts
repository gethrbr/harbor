import os from 'os';

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';

/**
 * Identifies this process when it claims a cron lease. Used only for
 * observability (who holds the lock) and to scope the best-effort release so a
 * process never releases a lease another instance has since re-claimed.
 */
const INSTANCE_ID = `${os.hostname()}:${process.pid}`;

/**
 * Run `fn` only if this instance can claim the single-leader lease for
 * `jobName`. In a multi-instance deploy every instance's cron fires, but the
 * guarded claim (Postgres re-checks the predicate under the row lock) lets
 * exactly one win; the rest skip. A crashed leader's lease expires after
 * `leaseMs` and becomes re-claimable, so the schedule never wedges.
 *
 * The lease is a row that is created free plus a guarded `updateMany`. On a
 * single-instance deploy the caller always wins, so it costs nothing.
 *
 * @returns `true` if this instance ran `fn` (was leader), `false` if it skipped.
 */
export async function withLeaderLock(
  jobName: string,
  leaseMs: number,
  fn: () => Promise<void>
): Promise<boolean> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + leaseMs);

  // Ensure the row exists exactly once, born free (lockedAt null) so the
  // guarded UPDATE below is the only claim path. Two concurrent first-time
  // upserts: one inserts, the other's create conflicts and falls through to the
  // no-op update - neither claims here.
  await prisma.cronLock.upsert({
    where: { jobName },
    create: { jobName },
    update: {},
  });

  const claim = await prisma.cronLock.updateMany({
    where: {
      jobName,
      OR: [{ lockedAt: null }, { expiresAt: { lt: now } }],
    },
    data: { lockedAt: now, lockedBy: INSTANCE_ID, expiresAt },
  });

  if (claim.count === 0) {
    logger.debug(`[LeaderLock] ${jobName} held by another instance: skipping`);
    return false;
  }

  // The lease is a heartbeat, not a one-off stamp. Without renewal, a job that
  // ran past `leaseMs` would look like a crashed leader, and a second instance
  // would claim the expired lease and run the same job concurrently. While `fn`
  // runs, the lease is pushed forward every third of its length, fenced on this
  // claim's `lockedAt` so a renewal never extends a lease another instance has
  // since taken. A crashed process stops renewing, so the lease still expires
  // and the schedule never wedges.
  const renewal = setInterval(
    () => {
      void renewLease(jobName, now, leaseMs);
    },
    Math.max(1000, Math.floor(leaseMs / 3))
  );
  // A pending renewal must not keep a shutting-down process alive.
  renewal.unref?.();

  try {
    await fn();
    return true;
  } finally {
    clearInterval(renewal);
    // Best-effort release, scoped to our ownership so we never free a lease a
    // peer re-claimed after ours expired. If this fails the lease simply
    // expires after leaseMs - no wedge.
    try {
      await prisma.cronLock.updateMany({
        where: { jobName, lockedBy: INSTANCE_ID },
        data: { lockedAt: null, lockedBy: null, expiresAt: null },
      });
    } catch (error) {
      logger.error(`[LeaderLock] Failed to release ${jobName} lease:`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** Extend this claim's lease; a miss means another instance owns it now. */
async function renewLease(
  jobName: string,
  claimedAt: Date,
  leaseMs: number
): Promise<void> {
  try {
    const renewed = await prisma.cronLock.updateMany({
      where: { jobName, lockedBy: INSTANCE_ID, lockedAt: claimedAt },
      data: { expiresAt: new Date(Date.now() + leaseMs) },
    });
    if (renewed.count === 0) {
      logger.warn(
        `[LeaderLock] ${jobName} lease was lost while the job ran; another instance may now be running it too`
      );
    }
  } catch (error) {
    // The next tick tries again; the lease only lapses if every renewal
    // inside `leaseMs` fails.
    logger.error(`[LeaderLock] Failed to renew ${jobName} lease:`, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
