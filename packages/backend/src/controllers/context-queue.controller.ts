/**
 * The two review queues, read back.
 *
 * The lanes are meant to be surfaced in the ten-minute week, not as a second
 * email, so they need a reader. Two things this endpoint does that the
 * digest cannot:
 *
 * It does not require an owner. The digest filters `ownerId != null`
 * because it has to have somebody to mail. That is a delivery constraint, and
 * measured on the real corpus it would hide 0 of 2 skills and 47% of
 * Fact rows from the surface - an unowned rule being, if anything, the more
 * likely one to have gone stale.
 *
 * It returns the instrument window with the rows. `never served` is only
 * a claim about the period something was watching. A surface that prints the
 * verdict without the window is asking a human to trust a measurement they
 * cannot see the edges of, which is the unmeasured-reads-as-zero failure one layer up from the one
 * `serving-signal.ts` fixes.
 */
import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { AuthRequest } from '@/lib/types/auth';
import { asyncHandler } from '@/middleware/async-handler';
import {
  type StaleAtom,
  type OwnerDigestBucket,
} from '@/services/context-stale-snapshot.service';
import { serviceRegistry } from '@/services/service-registry';

interface QueueRow {
  id: string;
  kind: StaleAtom['kind'];
  title: string;
  scopeLevel: string;
  /**
   * Which space a PROJECT-scoped row belongs to, so the surface
   * can decide whether THIS reader may act on it. Someone who manages the Space is not
   * someone who manages the workspace, and gating the verbs on `scopeLevel` alone would hide
   * them from the person who owns the rule.
   */
  spaceId: string | null;
  ageDays: number;
  lastReviewedAt: string | null;
  servingState: StaleAtom['servingState'];
  lastCitedAt: string | null;
  evidence: string;
  ownerId: string | null;
  ownerName: string | null;
}

const toRow = (bucket: OwnerDigestBucket, atom: StaleAtom): QueueRow => ({
  id: atom.id,
  kind: atom.kind,
  title: atom.title,
  scopeLevel: atom.scopeLevel,
  spaceId: atom.spaceId,
  ageDays: atom.ageDays,
  lastReviewedAt: atom.lastReviewedAt?.toISOString() ?? null,
  servingState: atom.servingState,
  // `null` travels as `null`. A never-cited row is not a row cited at the
  // epoch, and the same `?? 0` that is forbidden on a citation count
  // would here silently sort an unmeasured rule to the top of the queue.
  lastCitedAt: atom.lastCitedAt?.toISOString() ?? null,
  evidence: atom.evidence,
  ownerId: bucket.ownerId || null,
  ownerName: bucket.ownerName,
});

export const listContextQueues = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;

    // Security: the route asks
    // only for access, and every row carries a rule's title, so the rows
    // are kept to the Spaces this reader reaches.
    const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

    const service = serviceRegistry.getContextStaleSnapshotService();
    const snapshot = await service.snapshotWorkspace(workspaceId, new Date(), {
      requireOwner: false,
      readableSpaceIds,
    });

    if (!snapshot) {
      res.status(404).json({ success: false, error: 'Workspace not found' });
      return;
    }

    const rows = snapshot.owners.flatMap((bucket) =>
      bucket.atoms.map((atom) => ({ atom, row: toRow(bucket, atom) }))
    );

    res.json({
      success: true,
      data: {
        // Ordering is already applied per bucket by the service (verification
        // by cited-recently, pruning oldest-first); re-applied here because
        // flattening across owners interleaves them.
        pruning: rows
          .filter((r) => r.atom.reason === 'unused')
          .sort((a, b) => b.row.ageDays - a.row.ageDays)
          .map((r) => r.row),
        verification: rows
          .filter((r) => r.atom.reason === 'needs_reverify')
          .sort(
            (a, b) =>
              (b.atom.lastCitedAt?.getTime() ?? -1) -
              (a.atom.lastCitedAt?.getTime() ?? -1)
          )
          .map((r) => r.row),
        instrument: {
          // `null` = the serving instrument has never recorded anything here,
          // which is why the pruning lane will be empty rather than broken.
          since: snapshot.instrumentSince?.toISOString() ?? null,
        },
      },
    });
  }
);
