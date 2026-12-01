// Drain the outbox dead-letter.
//
// `ContextOutboxService.markRetryOrFail` gives a row ten attempts over about
// two hours and then marks it FAILED with a `logger.error`. Left alone, an
// approved rule whose CONVENTION_UPSERT failed ten times stays an ACTIVE
// Convention with no atom, served to nobody, and a revoke that failed ten times
// leaves an archived rule in recall. Ten attempts over two hours suits a
// transient fault, not an outage that lasts an afternoon.
//
// Nightly, this puts every FAILED row of an atom-affecting kind back on the
// queue with its attempts reset, so the worker gives it another ten. The
// window and the cap bound the cost of a row that will never succeed: after
// REQUEUE_WINDOW_DAYS it stays FAILED for good, and a run never requeues more
// than REQUEUE_LIMIT_PER_RUN. `lastError` is kept so the trail survives.
//
// STORE_MANIFEST_SPACE is deliberately not requeued: it is a DR projection of
// current state, and the next write to the same scope supersedes it
// (`hasNewerPendingProjection`). Re-running a stale one spaces stale state.
//
// The second half counts what no counter reports: prose atoms with no vector
// for the current model, which recall can reach only by their exact words.
// It reuses the full-sweep backfill, so it repairs what it counts and reports
// what it could not repair. Every workspace is swept (a maintenance job, see
// the safety note in `setup-cron.ts`), one manifest load each, at 04:40 UTC
// alongside the other nightly KG sweeps.
//
// concurrency: idempotent. The requeue re-checks `status: FAILED` inside the
// update predicate, and the backfill re-checks under the manifest CAS.

import {
  ContextOutboxKind,
  ContextOutboxStatus,
  type Prisma,
} from '@prisma/client';

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { counter, gauge } from '@/lib/utils/metrics.util';
import { serviceRegistry } from '@/services/service-registry';

export const REQUEUE_WINDOW_DAYS = 14;
export const REQUEUE_LIMIT_PER_RUN = 200;

/** Every kind whose failure leaves an atom wrong; the projection is not one. */
export const REQUEUE_KINDS: readonly ContextOutboxKind[] = [
  ContextOutboxKind.CONVENTION_UPSERT,
  ContextOutboxKind.CONVENTION_REVOKE,
  ContextOutboxKind.CONVENTION_GRADUATE,
  ContextOutboxKind.FACT_UPSERT,
  ContextOutboxKind.FACT_REVOKE,
  ContextOutboxKind.FACT_CHUNK_UPSERT,
  ContextOutboxKind.ATOM_SUPERSEDE_PROPAGATE,
  ContextOutboxKind.ATOM_EMBED,
];

/**
 * The client surface the job needs. A `Prisma.TransactionClient` satisfies it,
 * so a live proof can run the job inside a transaction it then rolls back.
 */
export type OutboxRequeueClient = Pick<
  Prisma.TransactionClient,
  'contextOutboxEvent' | 'workspace'
>;

interface OutboxRequeueSummary {
  requeued: number;
  requeuedByKind: Record<string, number>;
  /** FAILED rows still on the table after the run, every kind. */
  failedRemaining: number;
  workspacesSwept: number;
  /** Prose atoms still without a current-model vector after the sweep. */
  unembedded: number;
  durationMs: number;
}

const requeueFailedRows = async (
  client: OutboxRequeueClient,
  now: Date
): Promise<Pick<OutboxRequeueSummary, 'requeued' | 'requeuedByKind'>> => {
  const since = new Date(
    now.getTime() - REQUEUE_WINDOW_DAYS * 24 * 60 * 60 * 1000
  );
  const rows = await client.contextOutboxEvent.findMany({
    where: {
      status: ContextOutboxStatus.FAILED,
      kind: { in: [...REQUEUE_KINDS] },
      completedAt: { gte: since },
    },
    orderBy: { completedAt: 'asc' },
    take: REQUEUE_LIMIT_PER_RUN,
    select: { id: true, kind: true, workspaceId: true },
  });
  if (rows.length === 0) return { requeued: 0, requeuedByKind: {} };

  const result = await client.contextOutboxEvent.updateMany({
    where: {
      id: { in: rows.map((r) => r.id) },
      // Re-checked in the predicate: a row the worker or an operator moved
      // since the read is not ours to move again.
      status: ContextOutboxStatus.FAILED,
    },
    data: {
      status: ContextOutboxStatus.PENDING,
      attempts: 0,
      nextAttemptAt: now,
      completedAt: null,
    },
  });

  const requeuedByKind: Record<string, number> = {};
  for (const row of rows) {
    requeuedByKind[row.kind] = (requeuedByKind[row.kind] ?? 0) + 1;
    counter('kg.outbox.requeued', {
      workspaceId: row.workspaceId,
      kind: row.kind,
    });
  }
  return { requeued: result.count, requeuedByKind };
};

const sweepUnembeddedAtoms = async (
  client: OutboxRequeueClient
): Promise<Pick<OutboxRequeueSummary, 'workspacesSwept' | 'unembedded'>> => {
  const workspaces = await client.workspace.findMany({ select: { id: true } });
  const kg = serviceRegistry.getKnowledgeGraphService();
  let unembedded = 0;
  let swept = 0;
  for (const { id: workspaceId } of workspaces) {
    try {
      const { missing, embedded } =
        await kg.backfillWorkspaceProseEmbeddings(workspaceId);
      const remaining = Math.max(0, missing - embedded);
      gauge('kg.atom.unembedded', remaining, { workspaceId });
      unembedded += remaining;
      swept++;
    } catch (err) {
      // One workspace's failure is that workspace's failure; the others
      // still get their sweep, and the job's own log line names it.
      logger.warn('[context-outbox-requeue] embedding sweep failed', {
        workspaceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { workspacesSwept: swept, unembedded };
};

export async function runContextOutboxRequeueJob(
  opts: {
    client?: OutboxRequeueClient;
    /** The embedding sweep loads every workspace manifest; a proof skips it. */
    embedSweep?: boolean;
    now?: Date;
  } = {}
): Promise<OutboxRequeueSummary> {
  const started = Date.now();
  const client = opts.client ?? prisma;
  const now = opts.now ?? new Date();

  const { requeued, requeuedByKind } = await requeueFailedRows(client, now);

  const failedRemaining = await client.contextOutboxEvent.count({
    where: { status: ContextOutboxStatus.FAILED },
  });
  gauge('kg.outbox.failed_remaining', failedRemaining);

  const { workspacesSwept, unembedded } =
    opts.embedSweep === false
      ? { workspacesSwept: 0, unembedded: 0 }
      : await sweepUnembeddedAtoms(client);

  const summary: OutboxRequeueSummary = {
    requeued,
    requeuedByKind,
    failedRemaining,
    workspacesSwept,
    unembedded,
    durationMs: Date.now() - started,
  };
  logger.info('[context-outbox-requeue] run complete', summary);
  return summary;
}
