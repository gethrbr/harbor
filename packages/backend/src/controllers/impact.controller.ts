import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import { logError } from '@/lib/utils/promise-safety';
import { asyncHandler } from '@/middleware/async-handler';
import { getImpact } from '@/services/impact.service';

const numericParam = (raw: unknown): number | undefined => {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
};

/**
 * `GET /workspaces/:workspaceId/context/impact?windowDays=7|30|90`, the new
 * Home. Any other window falls back to 30 rather than 400ing, so a stray
 * param never fails a page render.
 */
export const getImpactHandler = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const data = await getImpact(prisma, workspaceId, {
        readableSpaceIds: await visibleSpaceIds(req.user!.id, workspaceId),
        windowDays: numericParam(req.query.windowDays),
      });
      res.json({ success: true, data });
    } catch (error) {
      logError(
        error,
        `ImpactController.getImpact - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);
