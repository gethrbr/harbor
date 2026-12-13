/**
 * `GET /workspaces/:workspaceId/context/session-rules?sessionIds=a,b`: the
 * rules Harbor sent into one chat's agent sessions, each marked broke, ok or
 * unchecked with what the mark rests on. Every definition is in
 * `session-rules.service.ts`.
 *
 * Keyed on `req.user.id` as well as the session ids, so a caller reads only
 * their own sessions; another person's session id answers an empty list.
 */
import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import { asyncHandler } from '@/middleware/async-handler';
import {
  listSessionRules,
  ruleOrigins,
} from '@/services/session-rules.service';

export const getSessionRules = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    // `validateSchema` has already split and bounded the list.
    const sessionIds = req.query.sessionIds as unknown as string[];
    const { workspaceId } = req.params;
    const userId = req.user!.id;
    const data = await listSessionRules(
      prisma,
      {
        workspaceId,
        userId,
        readableSpaceIds: await visibleSpaceIds(userId, workspaceId),
      },
      sessionIds
    );
    res.json({ success: true, data });
  }
);

/**
 * `GET .../context/session-rules/origins?conventionIds=a,b`: the chat each
 * rule was learned in, for the caller's own captures only. A rule with no
 * known origin is left out.
 */
export const getRuleOrigins = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const conventionIds = req.query.conventionIds as unknown as string[];
    const { workspaceId } = req.params;
    const userId = req.user!.id;
    const origins = await ruleOrigins(
      prisma,
      {
        workspaceId,
        userId,
        readableSpaceIds: await visibleSpaceIds(userId, workspaceId),
      },
      conventionIds
    );
    res.json({ success: true, data: { origins: Object.fromEntries(origins) } });
  }
);
