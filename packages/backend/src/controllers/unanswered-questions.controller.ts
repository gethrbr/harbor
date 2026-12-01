/**
 * The questions nobody answered, read back.
 *
 * **It returns the denominator with the rows, for the reason the queue
 * endpoint next door returns its instrument window.** Three groups above a
 * floor means nothing without "out of how many empty recalls": a workspace with
 * four empty recalls and a workspace with four hundred produce the same list,
 * and only one of them has a problem. `truncated` rides along for the same
 * reason - every count under a bitten row cap is a floor.
 *
 * People in the workspace only. These are the words this workspace's agents
 * searched on. Nothing here is served back to an agent.
 */
import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import { asyncHandler } from '@/middleware/async-handler';
import {
  DEFAULT_WINDOW_DAYS,
  MIN_ASKS,
  MIN_SESSIONS,
  MIN_TERMS,
  dismissUnansweredQuestion,
  readUnansweredQuestions,
  restoreUnansweredQuestion,
} from '@/services/unanswered-questions.service';

export const listUnansweredQuestions = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    const windowDays = req.query.windowDays
      ? Number(req.query.windowDays)
      : DEFAULT_WINDOW_DAYS;

    // The workspace access check proves access and stops there.
    // Space isolation is a SECOND rung, resolved here exactly as `listProposals`
    // does for the queue this section sits beside. Without it a reader
    // would see the search words of recalls made inside Spaces they are not in.
    const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

    const result = await readUnansweredQuestions(prisma, {
      workspaceId,
      windowDays,
      readableSpaceIds,
    });

    res.json({
      success: true,
      data: {
        groups: result.groups.map((group) => ({
          key: group.key,
          terms: group.terms,
          asks: group.asks,
          sessions: group.sessions,
          lastAskedAt: group.lastAskedAt.toISOString(),
        })),
        emptyRecalls: result.emptyRecalls,
        truncated: result.truncated,
        groupsFound: result.groupsFound,
        windowDays,
        // The floors travel with the rows so the surface can say WHY a quiet
        // list is quiet, rather than leaving a reader to assume nobody asked.
        floors: { asks: MIN_ASKS, sessions: MIN_SESSIONS, terms: MIN_TERMS },
      },
    });
  }
);

/**
 * A curator's "not a gap": the group stops being listed for the whole
 * workspace. The route holds `knowledge.curate` at the workspace, the same grant
 * a guardrail "Not for us" asks for, because the list it edits spans every Space.
 */
export const dismissUnansweredQuestionHandler = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    const { key } = req.body as { key: string };
    await dismissUnansweredQuestion(prisma, { workspaceId, key });
    res.json({ success: true });
  }
);

/** The toast's Undo. `key` rides the query string, so DELETE carries no body. */
export const restoreUnansweredQuestionHandler = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    const key = String(req.query.key);
    await restoreUnansweredQuestion(prisma, { workspaceId, key });
    res.json({ success: true });
  }
);
