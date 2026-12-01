import {
  ContextOutboxKind,
  ContextOutboxStatus,
  type ContextOutboxEvent,
  type Prisma,
} from '@prisma/client';

import { withSpaceNames } from '@/lib/kg/legacy-space-names';
import { STORED_FACT_ID_KEY } from '@/lib/kg/stored-values';
import logger from '@/lib/utils/logger';
import { counter, gauge } from '@/lib/utils/metrics.util';

import { BaseService } from './base.service';
import type { ManifestAdmit } from './knowledge-graph.service';
import { serviceRegistry } from './service-registry';

// Durable outbox for KG atom
// side-effects. Enqueue rows are written in the same prisma $transaction as
// the approval/entity row, so an approved Recommendation is guaranteed to
// reach the store and the manifest eventually. ContextOutboxWorker drains the queue with
// exponential backoff + an attempts cap.

// Exponential backoff schedule (capped at 1h). Index = attempt count before
// the failed try (so attempts=0 picks the first row in the array as the next
// delay after the failure). One-second floor lets a stuck worker retry the
// transient row inside the same poll tick instead of waiting a full minute.
const BACKOFF_MS: readonly number[] = [
  60_000, // 1m
  120_000, // 2m
  5 * 60_000, // 5m
  15 * 60_000, // 15m
  30 * 60_000, // 30m
  60 * 60_000, // 1h
];

export const MAX_ATTEMPTS = 10;
const DEFAULT_CLAIM_BATCH = 10;
/**
 * How long a claimed row stays invisible to other workers while one dispatches
 * it. Long enough for a full batch of slow KG calls; a worker that dies mid-row
 * gives the row back when this runs out, with the attempt already counted.
 */
export const CLAIM_LEASE_MS = 10 * 60 * 1000;

// Payload contracts are intentionally permissive (Prisma.JsonObject) so
// recommendation.service can enqueue without coupling to the KG service's
// argument shapes. The worker re-validates per kind before dispatching.
type ContextOutboxPayload = Prisma.JsonObject;

interface EnqueueOutboxInput {
  readonly workspaceId: string;
  readonly kind: ContextOutboxKind;
  readonly payload: ContextOutboxPayload;
}

// The transaction client surface - anything that can run create/update/find
// queries inside an enclosing $transaction. We accept either the full
// PrismaClient or a Prisma.TransactionClient so callers can pass `tx`.
export type OutboxPrismaClient = Pick<
  Prisma.TransactionClient,
  'contextOutboxEvent'
>;

export const computeNextAttemptAt = (attempts: number, now: Date): Date => {
  const idx = Math.min(attempts, BACKOFF_MS.length - 1);
  return new Date(now.getTime() + BACKOFF_MS[idx]);
};

// Truncate to fit a TEXT column safely without losing the first line of the
// stack. Postgres TEXT has no length limit but giant blobs are unhelpful and
// expensive to scan in drawers.
const ERROR_TRUNCATE = 2000;

const formatError = (err: unknown): string => {
  if (err instanceof Error) {
    const base = err.stack ?? `${err.name}: ${err.message}`;
    return base.length > ERROR_TRUNCATE ? base.slice(0, ERROR_TRUNCATE) : base;
  }
  const s = typeof err === 'string' ? err : JSON.stringify(err);
  return s.length > ERROR_TRUNCATE ? s.slice(0, ERROR_TRUNCATE) : s;
};

export class ContextOutboxService extends BaseService {
  // Enqueue an outbox row. When `tx` is passed (the recommended call shape
  // from inside approval transactions), the insert participates in the
  // caller's atomic write - so a row reaches the queue iff the approval
  // commits. Outside a transaction is allowed (e.g. backfill scripts) but
  // gives up the atomicity guarantee.
  async enqueue(
    input: EnqueueOutboxInput,
    tx?: OutboxPrismaClient
  ): Promise<ContextOutboxEvent> {
    const client = tx ?? this.prisma;
    return client.contextOutboxEvent.create({
      data: {
        workspaceId: input.workspaceId,
        kind: input.kind,
        payload: input.payload,
      },
    });
  }

  // Claim up to `limit` PENDING rows whose nextAttemptAt has passed. Uses a
  // SELECT … FOR UPDATE SKIP LOCKED + UPDATE pattern. Returns the claimed rows
  // so the worker can dispatch them.
  //
  // The row lock only lasts until this transaction commits, which is before the
  // worker dispatches anything. Without `claimedUntil` the row would stay PENDING
  // and due, and another process's next tick would claim it again while the first
  // was still running it. The lease keeps a claimed row claimed.
  async claimBatch(
    limit: number = DEFAULT_CLAIM_BATCH
  ): Promise<ContextOutboxEvent[]> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id"
        FROM "context_outbox_events"
        WHERE "status" = 'PENDING'
          AND "nextAttemptAt" <= NOW()
          AND ("claimedUntil" IS NULL OR "claimedUntil" <= NOW())
        ORDER BY "nextAttemptAt" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      `;
      if (rows.length === 0) return [];
      const ids = rows.map((r) => r.id);
      await tx.contextOutboxEvent.updateMany({
        where: { id: { in: ids } },
        data: {
          attempts: { increment: 1 },
          claimedUntil: new Date(Date.now() + CLAIM_LEASE_MS),
        },
      });
      return tx.contextOutboxEvent.findMany({
        where: { id: { in: ids } },
        orderBy: { nextAttemptAt: 'asc' },
      });
    });
  }

  async markDone(id: string): Promise<void> {
    await this.prisma.contextOutboxEvent.update({
      where: { id },
      data: {
        status: ContextOutboxStatus.DONE,
        completedAt: new Date(),
        lastError: null,
        claimedUntil: null,
      },
    });
  }

  // Schedule the row for another attempt. If the attempts cap is hit, the
  // row is marked FAILED so the worker stops retrying - an operator surfaces
  // these via the person drawer (the ContextEvent log).
  async markRetryOrFail(
    row: ContextOutboxEvent,
    err: unknown
  ): Promise<ContextOutboxStatus> {
    const lastError = formatError(err);
    // row.attempts is post-increment (claimBatch already bumped it).
    if (row.attempts >= MAX_ATTEMPTS) {
      await this.prisma.contextOutboxEvent.update({
        where: { id: row.id },
        data: {
          status: ContextOutboxStatus.FAILED,
          lastError,
          completedAt: new Date(),
          claimedUntil: null,
        },
      });
      logger.error('[context-outbox] row exhausted retries', {
        outboxId: row.id,
        kind: row.kind,
        attempts: row.attempts,
        lastError,
      });
      // The dead-letter had only the
      // log line above. An approved rule whose upsert failed ten times stays
      // an ACTIVE Convention with no atom, served to nobody, and a log line is
      // not a number anyone reads. The nightly requeue
      // (`context-outbox-requeue.job.ts`) drains what this counts.
      counter('kg.outbox.failed', {
        workspaceId: row.workspaceId,
        kind: row.kind,
      });
      return ContextOutboxStatus.FAILED;
    }
    await this.prisma.contextOutboxEvent.update({
      where: { id: row.id },
      data: {
        status: ContextOutboxStatus.PENDING,
        lastError,
        nextAttemptAt: computeNextAttemptAt(row.attempts, new Date()),
        claimedUntil: null,
      },
    });
    return ContextOutboxStatus.PENDING;
  }

  // Is there a later-created PENDING STORE_MANIFEST_SPACE row for the same scope
  // as `row`? This coalesces a write burst into a single projection of the
  // latest state. `createdAt >` excludes the row itself (same-ms ties both
  // space, which is idempotent). spaceId lives in the JSON payload, so the
  // scope match is a cheap JS filter over the few pending projections for this
  // workspace rather than a JSON query. PENDING-only: a superseding row that
  // FAILED must not cause this one to skip. Due-only: a governance-only
  // write queues its projection for later (`GOVERNANCE_DR_DEFER_MS` in
  // knowledge-graph.service), and a content write must not wait on it.
  private async hasNewerPendingProjection(
    row: ContextOutboxEvent,
    spaceId: string | null
  ): Promise<boolean> {
    const candidates = await this.prisma.contextOutboxEvent.findMany({
      where: {
        workspaceId: row.workspaceId,
        kind: ContextOutboxKind.STORE_MANIFEST_SPACE,
        status: ContextOutboxStatus.PENDING,
        createdAt: { gt: row.createdAt },
        nextAttemptAt: { lte: new Date() },
      },
      select: { payload: true },
    });
    return candidates.some((candidate) => {
      const payload = withSpaceNames(candidate.payload) as Prisma.JsonObject;
      const candidateSpaceId =
        typeof payload.spaceId === 'string' ? payload.spaceId : null;
      return candidateSpaceId === spaceId;
    });
  }

  /**
   * Admission check: does the row this event was minted from admit an atom?
   *
   * The admit path is asynchronous and carries its own payload: the enqueue
   * snapshots the row's fields and the drain writes the atom from that snapshot,
   * re-reading nothing. A row deleted or archived between enqueue and drain would
   * get its atom written anyway, from a row that is gone, leaving a live
   * atom no surface can see, edit or retire.
   *
   * The guard is a read, not a lock. The race it closes is minutes to hours wide
   * (the drain runs on an interval and retries), so re-checking at write time
   * removes essentially all of it. The residue, a delete landing inside this one
   * query, is what `healManifestMembershipDrift` backstops.
   *
   * Returns false (skip, mark done) when the row is gone or not ACTIVE. An
   * archive enqueues its own REVOKE, so skipping here cannot strand an atom.
   */
  private async rowStillAdmits(
    model: 'convention' | 'fact',
    payload: Prisma.JsonObject
  ): Promise<boolean> {
    const idKey = model === 'convention' ? 'conventionId' : STORED_FACT_ID_KEY;
    const id = payload[idKey];
    if (typeof id !== 'string') return true; // not ours to judge - let it write

    // Explicit reads rather than one dynamic delegate: Prisma's delegate
    // types do not unify, and casting through `unknown` to make them would give
    // up the compiler on exactly the query whose shape this guard depends on.
    const select = { status: true } as const;
    const rowRecord =
      model === 'convention'
        ? await this.prisma.convention.findUnique({ where: { id }, select })
        : await this.prisma.fact.findUnique({ where: { id }, select });
    if (rowRecord?.status === 'ACTIVE') return true;

    counter('kg.outbox.admit_skipped_row_gone', {
      kind: model,
      reason: rowRecord ? rowRecord.status : 'deleted',
    });
    logger.warn('[outbox] upsert skipped: the row it was minted from is gone', {
      model,
      id,
      status: rowRecord?.status ?? 'deleted',
    });
    return false;
  }

  /**
   * The same question as `rowStillAdmits`, asked
   * again by the KG write under its advisory lock. The early check above is a
   * read before the write: an archive (and its REVOKE, drained by another
   * worker) could land in between, and the upsert then put an archived rule
   * back into recall until the nightly reconcile. Asked under the lock, an
   * upsert and a revoke of the same row are decided in the order they write.
   *
   * `wantActive: false` is the revoke's side: a revoke that lost the race to a
   * Restore must not take the restored rule's atom out. A row that is gone is
   * never ACTIVE, so its revoke runs.
   */
  private admitWhileRowIs(
    model: 'convention' | 'fact',
    payload: Prisma.JsonObject,
    wantActive: boolean
  ): ManifestAdmit | undefined {
    const id =
      payload[model === 'convention' ? 'conventionId' : STORED_FACT_ID_KEY];
    if (typeof id !== 'string') return undefined;
    return async (client) => {
      const select = { status: true } as const;
      const row =
        model === 'convention'
          ? await client.convention.findUnique({ where: { id }, select })
          : await client.fact.findUnique({ where: { id }, select });
      const active = row?.status === 'ACTIVE';
      if (active === wantActive) return true;
      counter('kg.outbox.admit_skipped_under_lock', {
        kind: model,
        verb: wantActive ? 'upsert' : 'revoke',
      });
      return false;
    };
  }

  // Dispatch a single row to the KG service. Returns the resolved final
  // status. Pulled out for direct testing of the kind→KG call mapping.
  async dispatch(row: ContextOutboxEvent): Promise<ContextOutboxStatus> {
    try {
      const kg = serviceRegistry.getKnowledgeGraphService();
      const payload = withSpaceNames(row.payload) as Prisma.JsonObject;
      switch (row.kind) {
        case ContextOutboxKind.CONVENTION_UPSERT:
          if (!(await this.rowStillAdmits('convention', payload))) break;
          await kg.upsertConventionAtom(
            payload as unknown as Parameters<typeof kg.upsertConventionAtom>[0],
            { admit: this.admitWhileRowIs('convention', payload, true) }
          );
          break;
        case ContextOutboxKind.CONVENTION_REVOKE:
          await kg.revokeConventionAtom(
            payload as unknown as Parameters<typeof kg.revokeConventionAtom>[0],
            { admit: this.admitWhileRowIs('convention', payload, false) }
          );
          break;
        case ContextOutboxKind.CONVENTION_GRADUATE:
          // Durable provisional graduation column-flip.
          await kg.graduateConventionAtom(
            payload as unknown as Parameters<
              typeof kg.graduateConventionAtom
            >[0]
          );
          break;
        case ContextOutboxKind.FACT_UPSERT:
          if (!(await this.rowStillAdmits('fact', payload))) break;
          await kg.upsertFactAtom(
            payload as unknown as Parameters<typeof kg.upsertFactAtom>[0],
            { admit: this.admitWhileRowIs('fact', payload, true) }
          );
          break;
        case ContextOutboxKind.FACT_REVOKE:
          await kg.revokeFactAtom(
            payload as unknown as Parameters<typeof kg.revokeFactAtom>[0],
            { admit: this.admitWhileRowIs('fact', payload, false) }
          );
          break;
        case ContextOutboxKind.FACT_CHUNK_UPSERT:
          await kg.upsertMemoryChunkAtoms(
            payload as unknown as Parameters<
              typeof kg.upsertMemoryChunkAtoms
            >[0]
          );
          break;
        case ContextOutboxKind.SKILL_UPSERT:
          // Skills are retired: an old row is marked done without a write.
          break;
        case ContextOutboxKind.SKILL_REVOKE:
          // Skills are retired: drop any leftover skill atoms in this workspace.
          await kg.revokeLegacySkillAtoms(row.workspaceId);
          break;
        case ContextOutboxKind.STORE_MANIFEST_SPACE: {
          // Async object-store DR projection. Scope rides
          // in payload.spaceId (null, so workspace scope; the row is already
          // workspace-keyed).
          const spaceId =
            typeof payload.spaceId === 'string' ? payload.spaceId : null;
          // Coalesce-to-latest: if a strictly-newer projection for this exact
          // scope is still PENDING, this row is superseded: the newer drain
          // spaces the same-or-fresher live PG state, so projecting now is
          // pure redundant object-store work. Skip it (still markDone below). The newest
          // row for a scope always spaces (nothing is newer than it).
          if (await this.hasNewerPendingProjection(row, spaceId)) {
            counter('kg.store_dr.coalesced_skips', {
              workspaceId: row.workspaceId,
            });
            break;
          }
          await kg.spaceScopeToStore({
            workspaceId: row.workspaceId,
            spaceId,
          });
          // DR lag: wall time from the PG commit (≈ row.createdAt) to the object store
          // catching up. Steady-state is the drain interval; a climbing value
          // means the projector is falling behind (DR degrading, reads fine).
          // A governance-only row reads ~10 min by design (its deferral).
          gauge('kg.store_dr.lag_ms', Date.now() - row.createdAt.getTime(), {
            workspaceId: row.workspaceId,
          });
          break;
        }
        case ContextOutboxKind.ATOM_SUPERSEDE_PROPAGATE:
          // Propagate a supersession to whoever relied on the
          // now-stale fact. Owned by SupersedePropagatorService (not the KG
          // service): reverse-lookup SpawnInjectionLog → stamp
          // SessionContextCorrection receipts → land the blast-radius count on
          // AtomConflict.affectedSessionCount + bump contextVersion. The service
          // validates the payload itself and is idempotent under retry.
          await serviceRegistry
            .getSupersedePropagatorService()
            .propagate(payload);
          break;
        case ContextOutboxKind.ATOM_EMBED: {
          // A prose atom committed without a vector because the write-path embed
          // failed. Repair it through the scoped backfill, which filters by
          // `atomNeedsEmbedding` under the CAS load, so this is idempotent and a
          // no-op if a later write (or the person sweep) already supplied the
          // vector. Scope rides in `payload.spaceId` (null means workspace),
          // mirroring STORE_MANIFEST_SPACE.
          //
          // `onlyAtomIds` is not optional here even though the unfiltered
          // backfill would also fix this atom. After a `KG_EMBEDDING_MODEL` bump
          // every atom reads as needing a vector, so an unscoped call would
          // re-embed the whole corpus off one queue row - and again on each of
          // the 10 retries. Keep the row's work proportional to the row.
          const atomId =
            typeof payload.atomId === 'string' ? payload.atomId : null;
          if (!atomId) {
            // Nothing to repair and nothing to retry into: a row without an id
            // can only fail forever. Drain it rather than burn the attempt cap.
            logger.warn('[outbox] ATOM_EMBED row has no atomId: draining', {
              workspaceId: row.workspaceId,
            });
            break;
          }
          const spaceId =
            typeof payload.spaceId === 'string' ? payload.spaceId : null;
          const only = new Set([atomId]);
          const res = spaceId
            ? await kg.backfillSpaceProseEmbeddings(
                row.workspaceId,
                spaceId,
                only
              )
            : await kg.backfillWorkspaceProseEmbeddings(row.workspaceId, only);
          // `embedded: 0` is a legitimate terminal outcome, not a failure: the
          // atom was revoked, superseded, or embedded by a different run between
          // the enqueue and now. Throwing to force a retry would spin on rows
          // that can never change.
          counter('kg.embed.retry_dispatched', {
            workspaceId: row.workspaceId,
            repaired: String(res.embedded > 0),
          });
          break;
        }
        default: {
          const _exhaustive: never = row.kind;
          throw new Error(`Unhandled outbox kind: ${String(_exhaustive)}`);
        }
      }
      await this.markDone(row.id);
      return ContextOutboxStatus.DONE;
    } catch (err) {
      return this.markRetryOrFail(row, err);
    }
  }

  // Stats for the person / overview tile. Cheap aggregate over the status
  // index. Per-workspace scope keeps multi-tenant boundaries clean.
  async getStats(workspaceId: string): Promise<{
    pending: number;
    failed: number;
    done: number;
  }> {
    const groups = await this.prisma.contextOutboxEvent.groupBy({
      by: ['status'],
      where: { workspaceId },
      _count: { _all: true },
    });
    const out = { pending: 0, failed: 0, done: 0 };
    for (const g of groups) {
      if (g.status === ContextOutboxStatus.PENDING) out.pending = g._count._all;
      else if (g.status === ContextOutboxStatus.FAILED)
        out.failed = g._count._all;
      else if (g.status === ContextOutboxStatus.DONE) out.done = g._count._all;
    }
    return out;
  }
}
