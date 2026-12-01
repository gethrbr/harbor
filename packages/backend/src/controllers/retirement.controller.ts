/**
 * The retirement receipt, read back.
 *
 * An automatic act with no receipt is indistinguishable from data loss. The way
 * back is `Activate` on an archived row, which re-mints the atom; this endpoint
 * is the sentence next to that button.
 *
 * It serves both outcomes. A `retired` receipt explains a rule that is already
 * gone; a `proposed` one flags a rule that is still active and probably dead.
 */
import { Response } from 'express';

import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import { asyncHandler } from '@/middleware/async-handler';

/** A page of receipts is small by construction - retirements are rare events. */
const RECEIPT_LIMIT = 200;

export const listRetirements = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;

    const rows = await prisma.atomRetirement.findMany({
      where: { workspaceId },
      orderBy: { decidedAt: 'desc' },
      take: RECEIPT_LIMIT,
    });

    res.json({
      success: true,
      data: rows.map((row) => ({
        atomId: row.atomId,
        conventionId: row.conventionId,
        factId: row.factId,
        outcome: row.outcome,
        cause: row.cause,
        undecidableReason: row.undecidableReason,
        evidence: row.evidence,
        signalKind: row.signalKind,
        signalRef: row.signalRef,
        reposInScope: row.reposInScope,
        // `null` travels as `null`, never coerced to 0. The rule:
        // *"the receipt states the citation count, or not measured - never
        // `0`"*. A `?? 0` anywhere on this path is the unmeasured-reads-as-zero bug.
        citationCount: row.citationCount,
        decidedAt: row.decidedAt.toISOString(),
      })),
    });
  }
);
