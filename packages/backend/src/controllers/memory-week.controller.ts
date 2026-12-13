import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import { logError } from '@/lib/utils/promise-safety';
import { asyncHandler } from '@/middleware/async-handler';
import { getMemoryWeek } from '@/services/memory-week.service';

/**
 * `GET /workspaces/:workspaceId/context/memory-week?utcOffset=120`: the
 * meter's last 7 days, day by day, on the viewer's calendar. Every definition
 * lives in `memory-week.service.ts`.
 */
export const getMemoryWeekHandler = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;
      // `validateSchema` has already turned it into a bounded number.
      const utcOffset = req.query.utcOffset as unknown as number | undefined;
      const data = await getMemoryWeek(prisma, workspaceId, {
        userId,
        readableSpaceIds: await visibleSpaceIds(userId, workspaceId),
        utcOffsetMinutes: utcOffset ?? 0,
      });
      res.json({ success: true, data });
    } catch (error) {
      logError(
        error,
        `MemoryWeekController.getMemoryWeek - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);
