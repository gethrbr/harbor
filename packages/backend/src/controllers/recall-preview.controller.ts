/**
 * `POST /workspaces/:workspaceId/context/recall-preview`: the Harbor rules the
 * prompt hook would send an agent for the words being typed, for the Threads
 * page's line under the chat box.
 *
 * The same selection the hook's `POST /context/session-bundle` makes
 * (`pickPromptRecall`), for the signed-in person, with nothing recorded and no
 * model paid for: see `previewPromptRecall` for what it leaves out.
 */
import { Response } from 'express';

import { readSnapshot } from '@/knowledge/store';
import { AuthRequest } from '@/lib/types/auth';
import logger from '@/lib/utils/logger';
import type { RecallPreviewBody } from '@/lib/validations/recall-preview.validation';
import { asyncHandler } from '@/middleware/async-handler';
import { previewPromptRecall } from '@/services/prompt-recall.service';

/**
 * The git remote the last scan recorded for repo `repoId` of the knowledge
 * summary, or undefined: no scan, no such repo, a repo with no remote, or a
 * snapshot this version cannot read. Then scope resolves as for a hook with no
 * origin.
 */
async function scannedOrigin(
  workspaceId: string,
  repoId: string
): Promise<string | undefined> {
  try {
    const snapshot = await readSnapshot(workspaceId);
    return snapshot?.repos.find((r) => r.id === repoId)?.origin ?? undefined;
  } catch (error: unknown) {
    logger.warn('[recall-preview] snapshot unreadable; no origin', {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

export const postRecallPreview = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    // `validateSchema` has already trimmed and bounded the body.
    const { taskContext, originUrl, repoId, agent } =
      req.body as RecallPreviewBody;
    const { workspaceId } = req.params;
    const data = await previewPromptRecall({
      workspaceId,
      userId: req.user!.id,
      taskContext,
      originUrl:
        originUrl ??
        (repoId ? await scannedOrigin(workspaceId, repoId) : undefined),
      agent,
    });
    res.json({ success: true, data });
  }
);
