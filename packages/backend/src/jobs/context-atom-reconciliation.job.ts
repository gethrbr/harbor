// Atom-status reconciliation.
//
// The durable outbox and the entity-service fireKgHook route every archive
// through the queue. A row can still strand in two ways:
//   - the entity update commits but the fire-and-forget outbox enqueue throws
//     (process crash, DB hiccup, transient ECONNRESET);
//   - a row was archived before the outbox existed and never had a hook fire.
//
// This sweep catches both. For each ARCHIVED Convention / Fact
// row that has NO context_outbox_events row of the corresponding REVOKE kind,
// we enqueue one. The KG revoke is idempotent, so a stranded duplicate row
// (e.g. enqueued + completed + we missed the DONE check) costs one no-op KG
// call but never corrupts data.
//
// Caps the per-run work at SWEEP_LIMIT_PER_KIND so a one-time backlog never
// monopolises the worker for the whole day; the next nightly run picks up
// the remainder.

import { ContextOutboxKind } from '@prisma/client';

import {
  STORED_FACT_ID_KEY,
  STORED_FACT_REVOKE_OUTBOX_KIND,
} from '@/lib/kg/stored-values';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { serviceRegistry } from '@/services/service-registry';

const SWEEP_LIMIT_PER_KIND = 500;

interface AtomReconciliationSummary {
  conventionRevokesEnqueued: number;
  factRevokesEnqueued: number;
  durationMs: number;
}

interface DriftRow {
  id: string;
  workspaceId: string;
}

const findConventionDrift = async (limit: number): Promise<DriftRow[]> =>
  prisma.$queryRaw<DriftRow[]>`
    SELECT c."id", c."workspaceId"
    FROM "conventions" c
    WHERE c."status" = 'ARCHIVED'
      AND NOT EXISTS (
        SELECT 1 FROM "context_outbox_events" o
        WHERE o."kind" = 'CONVENTION_REVOKE'
          AND o."payload" ->> 'conventionId' = c."id"
      )
    ORDER BY c."updatedAt" ASC
    LIMIT ${limit}
  `;

const findFactDrift = async (limit: number): Promise<DriftRow[]> =>
  prisma.$queryRaw<DriftRow[]>`
    SELECT t."id", t."workspaceId"
    FROM "team_memories" t
    WHERE t."status" = 'ARCHIVED'
      AND NOT EXISTS (
        SELECT 1 FROM "context_outbox_events" o
        WHERE o."kind" = ${STORED_FACT_REVOKE_OUTBOX_KIND}::"ContextOutboxKind"
          AND o."payload" ->> ${STORED_FACT_ID_KEY} = t."id"
      )
    ORDER BY t."updatedAt" ASC
    LIMIT ${limit}
  `;

const enqueueRevokes = async (
  rows: DriftRow[],
  kind: ContextOutboxKind,
  payloadIdKey: 'conventionId' | typeof STORED_FACT_ID_KEY
): Promise<number> => {
  const outbox = serviceRegistry.getContextOutboxService();
  let enqueued = 0;
  for (const row of rows) {
    try {
      await outbox.enqueue({
        workspaceId: row.workspaceId,
        kind,
        payload: {
          [payloadIdKey]: row.id,
          workspaceId: row.workspaceId,
          // This sweep exists because an ARCHIVED row kept a live atom;
          // the retirement it enqueues is the drift being healed, not a fresh
          // decision, and the ledger must be able to tell those apart. Without
          // this label a nightly heal would read as a week of human archiving.
          cause: 'reconcile',
        },
      });
      enqueued++;
    } catch (error) {
      // One row's enqueue failure must not abort the sweep; the next run
      // picks it up.
      logger.warn(
        '[ContextAtomReconciliation] enqueue failed; will retry next run',
        {
          kind,
          rowId: row.id,
          error: error instanceof Error ? error.message : 'unknown',
        }
      );
    }
  }
  return enqueued;
};

export async function runContextAtomReconciliationJob(): Promise<AtomReconciliationSummary> {
  const start = Date.now();
  logger.info('[ContextAtomReconciliation] starting sweep', {
    limitPerKind: SWEEP_LIMIT_PER_KIND,
  });

  const [conventions, facts] = await Promise.all([
    findConventionDrift(SWEEP_LIMIT_PER_KIND),
    findFactDrift(SWEEP_LIMIT_PER_KIND),
  ]);

  const [conventionRevokesEnqueued, factRevokesEnqueued] = await Promise.all([
    enqueueRevokes(
      conventions,
      ContextOutboxKind.CONVENTION_REVOKE,
      'conventionId'
    ),
    enqueueRevokes(facts, ContextOutboxKind.FACT_REVOKE, STORED_FACT_ID_KEY),
  ]);

  const summary: AtomReconciliationSummary = {
    conventionRevokesEnqueued,
    factRevokesEnqueued,
    durationMs: Date.now() - start,
  };

  logger.info('[ContextAtomReconciliation] sweep complete', summary);
  return summary;
}
