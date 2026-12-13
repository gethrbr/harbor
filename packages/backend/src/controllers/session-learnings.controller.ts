/**
 * `GET /workspaces/:workspaceId/context/session-learnings?sessionIds=a,b`:
 * what Harbor learned from one chat's agent sessions, for `harbor thread`.
 * `POST .../session-learnings/:learningId/undo`: Undo on one of them, in the chat.
 * `POST .../session-learnings/link`: tie what an agent saved in a chat Harbor ran
 * to that chat's session id, so the chat finds it when it is read again.
 *
 * Keyed on `req.user.id` as well as the session ids, so a caller reads only
 * their own captures and preferences; another person's session id answers an
 * empty list.
 */
import { Response } from 'express';

import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import { asyncHandler } from '@/middleware/async-handler';
import { deletePreference } from '@/services/personal-preferences.service';
import { serviceRegistry } from '@/services/service-registry';
import {
  linkSessionLearnings,
  listSessionLearnings,
  undoSessionLearning,
} from '@/services/session-learnings.service';

/**
 * Tie the `lrn_`/`pref_` ids an agent was shown in one chat to that chat's
 * session id. The caller's own rows only, never one already tied.
 */
export const linkLearnings = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    // `validateSchema` has already checked and bounded the body.
    const { sessionId, refs } = req.body as {
      sessionId: string;
      refs: string[];
    };
    const data = await linkSessionLearnings(
      prisma,
      { workspaceId: req.params.workspaceId, userId: req.user!.id },
      sessionId,
      refs
    );
    res.json({ success: true, data });
  }
);

export const getSessionLearnings = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    // `validateSchema` has already split and bounded the list.
    const sessionIds = req.query.sessionIds as unknown as string[];
    const data = await listSessionLearnings(
      prisma,
      { workspaceId: req.params.workspaceId, userId: req.user!.id },
      sessionIds
    );
    res.json({ success: true, data });
  }
);

/**
 * Undo one learning the signed-in person recorded. A refusal is a 200 with
 * `ok: false` and the reason, so the chat can say which it was; only a
 * learning that is not theirs (or not there) is a 404.
 */
export const undoLearning = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const data = await undoSessionLearning(
      prisma,
      serviceRegistry.getStagingService(),
      deletePreference,
      { workspaceId: req.params.workspaceId, userId: req.user!.id },
      req.params.learningId
    );
    res
      .status(data.error === 'not_found' ? 404 : 200)
      .json({ success: data.ok, data });
  }
);
