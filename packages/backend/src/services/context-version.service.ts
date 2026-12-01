import type { Prisma } from '@prisma/client';

import logger from '@/lib/utils/logger';

import { BaseService } from './base.service';

// Live invalidation channel.
//
// `Workspace.contextVersion` is a monotonically-increasing counter bumped on
// every context mutation. A client polls `/context/version` and skips its
// expensive bundle fetch when the value matches the last one it saw, so
// context staleness propagates on the next poll, independent of token TTL.
//
// Bump is idempotent-safe (a strict increment), so over-bumping is fine -
// every mutating call site is expected to call it. Under-bumping silently
// degrades to "a client misses the new rule for one poll" which is
// recoverable (the next poll re-checks).

// Anything that can run a workspace.update inside an enclosing $transaction.
// Mirrors the shape of OutboxPrismaClient so call sites can pass `tx`.
type ContextVersionPrismaClient = Pick<Prisma.TransactionClient, 'workspace'>;

export class ContextVersionService extends BaseService {
  // Bump within the caller's transaction when passed (recommended from
  // recommendation.service approve / dismiss paths - the bump becomes part
  // of the atomic approval write, so a committed approval is guaranteed to
  // surface on the next /version poll). Outside a tx is
  // allowed for fire-and-forget entity mutations (fireKgHook) where
  // durability is best-effort.
  async bump(
    workspaceId: string,
    tx?: ContextVersionPrismaClient
  ): Promise<number> {
    const client = tx ?? this.prisma;
    try {
      const updated = await client.workspace.update({
        where: { id: workspaceId },
        data: { contextVersion: { increment: 1 } },
        select: { contextVersion: true },
      });
      return updated.contextVersion;
    } catch (err) {
      // Direct-mutation call sites (fireKgHook) call this fire-and-forget;
      // a thrown error here would surface as an unhandled rejection. Log
      // and swallow - the next mutation re-bumps. Inside an explicit tx,
      // the caller propagates the throw (we don't catch on the tx path,
      // see below).
      if (!tx) {
        logger.warn('[ContextVersionService] bump failed (non-blocking)', {
          workspaceId,
          error: err instanceof Error ? err.message : String(err),
        });
        return -1;
      }
      throw err;
    }
  }

  async get(workspaceId: string): Promise<number> {
    const row = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { contextVersion: true },
    });
    if (!row) return 0;
    return row.contextVersion;
  }
}
