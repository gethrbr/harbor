import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import { logError } from '@/lib/utils/promise-safety';
import { asyncHandler } from '@/middleware/async-handler';
import { getMemoryMeter } from '@/services/memory-meter.service';

/**
 * `GET /workspaces/:workspaceId/context/memory-meter`: rules repeated for you,
 * mistakes blocked and corrections learned over the last 7 and 30 days. Every
 * definition lives in `memory-meter.service.ts`.
 */
export const getMemoryMeterHandler = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;
      const data = await getMemoryMeter(prisma, workspaceId, {
        userId,
        readableSpaceIds: await visibleSpaceIds(userId, workspaceId),
      });
      res.json({ success: true, data });
    } catch (error) {
      logError(
        error,
        `MemoryMeterController.getMemoryMeter - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);
