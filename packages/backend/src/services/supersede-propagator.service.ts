import { ConflictEntityType, Prisma } from '@prisma/client';

import { conventionAtomKey, factAtomKey } from '@/lib/kg/atom-keys';
import { countSessionsForAtomKey } from '@/lib/kg/injection-footprint';
import logger from '@/lib/utils/logger';

import { BaseService } from './base.service';
import { serviceRegistry } from './service-registry';

/**
 * The Self-Correcting Loop (propagation).
 *
 * Drains an `ATOM_SUPERSEDE_PROPAGATE` outbox event (enqueued in-tx with the
 * archive). For the superseded convention it finds the sessions that consumed
 * it (`SpawnInjectionLog`, `SessionRetrievalLog`, via its `ka_conv_<id>` key),
 * stamps each with a `SessionContextCorrection` receipt keyed by bare session
 * id, lands the count on `AtomConflict.affectedSessionCount`, and bumps
 * `contextVersion`. Every step is idempotent, so the worker can re-run it.
 */

/** Payload for `ContextOutboxKind.ATOM_SUPERSEDE_PROPAGATE`. All ids are RAW. */
interface SupersedePropagatePayload {
  readonly workspaceId: string;
  readonly supersededAtomId: string; // raw Convention (or Fact) id of the loser
  /**
   * Which table the loser is in. Events enqueued without it were Conventions.
   */
  readonly supersededEntityType: ConflictEntityType;
  readonly winnerAtomId: string | null; // raw Convention id of the winner
  readonly conflictId: string;
}

// Bounds the per-tick write volume for a pathologically popular atom (injected
// into thousands of sessions). The exact count is still reported honestly on the
// conflict; only the number of receipt ROWS written is capped (+ a warn log).
export const STAMP_CAP = 1000;

export class SupersedePropagatorService extends BaseService {
  async propagate(rawPayload: Prisma.JsonObject): Promise<void> {
    const {
      workspaceId,
      supersededAtomId,
      supersededEntityType,
      winnerAtomId,
      conflictId,
    } = parsePayload(rawPayload);

    // Bridge raw Convention.id → canonical KG atom key. The injection log stores
    // `ka_conv_<id>`, never the raw id - this is the silent-zero footgun. A
    // replaced fact is served as `ka_tmem_<id>`, so it bridges to that.
    const atomKey =
      supersededEntityType === ConflictEntityType.FACT
        ? factAtomKey(supersededAtomId)
        : conventionAtomKey(supersededAtomId);

    // If the conflict was cascade-deleted between enqueue and drain, there is
    // nothing to land the count on, and the receipt's `conflictId` FK would
    // violate on createMany and dead-letter the event. Treat it as already done.
    const conflict = await this.prisma.atomConflict.findUnique({
      where: { id: conflictId },
      select: { id: true },
    });
    if (!conflict) {
      logger.warn(
        '[supersede-propagate] conflict gone (cascade-deleted); skipping',
        {
          workspaceId,
          conflictId,
          supersededAtomId,
        }
      );
      return;
    }

    // Capped, deterministic set of distinct sessions, keyed by the bare session
    // id (`split_part(..,'#',1)` strips the per-spawn suffix) so a resumed
    // session matches its receipt. A raw `UNION` de-duplicates unambiguously.
    // `$queryRaw` is outside the type system: check column names by hand. The
    // second arm is the CLI's sessions, kept 7 days.
    const sessions = await this.prisma.$queryRaw<{ sessionId: string }[]>`
      SELECT "sessionId" FROM (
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
      ORDER BY "sessionId"
      LIMIT ${STAMP_CAP}
    `;

    // Exact blast radius. In the common case (< CAP) the stamped set IS every
    // affected session, so no second query. Only when we hit the cap do we pay an
    // exact COUNT(DISTINCT base-session) and log the truncation (never a silent cap).
    let affectedSessionCount = sessions.length;
    if (sessions.length === STAMP_CAP) {
      affectedSessionCount = await countSessionsForAtomKey(
        this.prisma,
        workspaceId,
        atomKey
      );
      logger.warn('[supersede-propagate] session stamping capped', {
        workspaceId,
        conflictId,
        supersededAtomId,
        cap: STAMP_CAP,
        affectedSessionCount,
      });
    }

    // Stamp the receipts. Idempotent under retry via the
    // (sessionId, supersededAtomId, conflictId) unique constraint.
    let stampedNow = 0;
    if (sessions.length > 0) {
      const { count } = await this.prisma.sessionContextCorrection.createMany({
        data: sessions.map((s) => ({
          workspaceId,
          sessionId: s.sessionId,
          supersededAtomId,
          winnerAtomId,
          conflictId,
        })),
        skipDuplicates: true,
      });
      stampedNow = count;
    }

    // Land the count. `updateMany` (not `update`) so a cascade-deleted conflict is
    // a no-op, not a P2025 throw. SET (not increment) → retry-stable.
    await this.prisma.atomConflict.updateMany({
      where: { id: conflictId },
      data: { affectedSessionCount },
    });

    // The approve-time bump fires before this async worker writes the receipts,
    // so clients need a second bump to see them. Fire-and-forget: a miss only
    // delays one refetch. Gate on rows actually written this run, so a retry of
    // an already-propagated event does not re-bump.
    if (stampedNow > 0) {
      await serviceRegistry.getContextVersionService().bump(workspaceId);
    }

    logger.info('[supersede-propagate] propagated supersession', {
      workspaceId,
      conflictId,
      supersededAtomId,
      affectedSessionCount,
      stamped: stampedNow,
      sessionsFound: sessions.length,
    });
  }
}

/**
 * Validate the permissive JSON payload into a typed shape. A malformed payload
 * throws so the outbox surfaces it (retry → FAIL after the attempts cap) rather
 * than silently no-op'ing a lost propagation.
 */
const parsePayload = (p: Prisma.JsonObject): SupersedePropagatePayload => {
  const workspaceId = typeof p.workspaceId === 'string' ? p.workspaceId : '';
  const supersededAtomId =
    typeof p.supersededAtomId === 'string' ? p.supersededAtomId : '';
  const conflictId = typeof p.conflictId === 'string' ? p.conflictId : '';
  const winnerAtomId =
    typeof p.winnerAtomId === 'string' ? p.winnerAtomId : null;
  const supersededEntityType =
    p.supersededEntityType === ConflictEntityType.FACT
      ? ConflictEntityType.FACT
      : ConflictEntityType.CONVENTION;

  if (!workspaceId || !supersededAtomId || !conflictId) {
    throw new Error(
      `[supersede-propagate] malformed payload (need workspaceId, supersededAtomId, conflictId): ${JSON.stringify(
        p
      )}`
    );
  }
  return {
    workspaceId,
    supersededAtomId,
    supersededEntityType,
    winnerAtomId,
    conflictId,
  };
};
