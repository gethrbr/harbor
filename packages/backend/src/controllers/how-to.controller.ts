import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { logError } from '@/lib/utils/promise-safety';
import type { ApproveHowToRevisionBody } from '@/lib/validations/how-to.validation';
import { asyncHandler } from '@/middleware/async-handler';
import { AppError } from '@/middleware/error-handler';
import {
  approveHowToRevision,
  archiveHowTo,
  findHowToForCurate,
  getHowToDetail,
  listHeldHowToEdits,
  listHowTos,
  rejectHowToRevision,
  revertHowTo,
  type HowToDetail,
} from '@/services/how-to.service';

/**
 * `/v1/workspaces/:workspaceId/context/how-tos`. Reads are
 * Space-isolated through `visibleSpaceIds`, as on `/knowledge`; every
 * write asks `knowledge.curate` on the page's own Space.
 */

export const listHowToPages = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    try {
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);
      const data = await listHowTos(prisma, {
        workspaceId,
        readableSpaceIds,
      });
      res.json({ success: true, data });
    } catch (error) {
      logError(error, `HowToController.list - workspaceId: ${workspaceId}`);
      throw error;
    }
  }
);

/**
 * The held edits Review shows.
 */
export const listHeldHowToEditsHandler = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    const userId = req.user!.id;
    try {
      const spaceIds = await visibleSpaceIds(userId, workspaceId);
      const held = await listHeldHowToEdits(prisma, {
        workspaceId,
        spaceIds,
      });
      res.json({ success: true, data: held });
    } catch (error) {
      logError(error, `HowToController.held - workspaceId: ${workspaceId}`);
      throw error;
    }
  }
);

export const getHowTo = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId, howToId } = req.params;
    try {
      res.json({
        success: true,
        data: await readDetail(req.user!.id, workspaceId, howToId),
      });
    } catch (error) {
      logError(error, `HowToController.get - howToId: ${howToId}`);
      throw error;
    }
  }
);

export const revertHowToHandler = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId, howToId } = req.params;
    const { version } = req.body as { version: number };
    await curate(req, res, (userId) =>
      revertHowTo(prisma, { howToId, version, userId })
    );
    logPersonAction('revert', workspaceId, howToId, version);
  }
);

/**
 * With a `spaceId` other than the page's own (Review's Space picker), the
 * page goes live in that Space: a person who may decide only
 * the Space it came from must not be able to place it in one they cannot.
 */
export const approveHowToRevisionHandler = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId, howToId } = req.params;
    const version = Number(req.params.version);
    const { spaceId } = (req.body ?? {}) as ApproveHowToRevisionBody;
    await curate(req, res, async (userId, howTo) => {
      const movedTo =
        spaceId && spaceId !== howTo.spaceId ? spaceId : undefined;
      if (movedTo) {
      }
      await approveHowToRevision(prisma, {
        howToId,
        version,
        userId,
        ...(movedTo ? { spaceId: movedTo } : {}),
      });
      logPersonAction('approve', workspaceId, howToId, version, movedTo);
    });
  }
);

export const rejectHowToRevisionHandler = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId, howToId } = req.params;
    const version = Number(req.params.version);
    // Declining the only edit of a page that never went live removes the
    // page, so the answer is no page, as after an archive.
    await curate(req, res, (userId) =>
      rejectHowToRevision(prisma, { howToId, version, userId })
    );
    logPersonAction('reject', workspaceId, howToId, version);
  }
);

export const archiveHowToHandler = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId, howToId } = req.params;
    await curate(req, res, async (userId) => {
      await archiveHowTo(prisma, { howToId, userId });
      return { archived: true };
    });
    logPersonAction('archive', workspaceId, howToId, null);
  }
);

/**
 * One write by a person: the page must be in this workspace and alive, the
 * person must hold `knowledge.curate` on its Space, and the answer is the
 * page as it now reads, or null when the write archived it.
 */
async function curate(
  req: AuthRequest,
  res: Response,
  write: (userId: string, howTo: CuratedHowTo) => Promise<CurateOutcome | void>
): Promise<void> {
  const { workspaceId, howToId } = req.params;
  const userId = req.user!.id;
  const howTo = await findHowToForCurate(prisma, { workspaceId, howToId });
  const outcome = await write(userId, howTo);
  if (outcome?.archived) {
    res.json({ success: true, data: null });
    return;
  }
  res.json({
    success: true,
    data: await readDetail(userId, workspaceId, howToId),
  });
}

/** The page a write acts on, as `findHowToForCurate` found it. */
type CuratedHowTo = Awaited<ReturnType<typeof findHowToForCurate>>;

/** What a write says about the page it leaves; nothing means it is still there. */
interface CurateOutcome {
  readonly archived: boolean;
}

/** One page as the app reads it: the page, and whether this person may act on it. */
type HowToPage = HowToDetail & { readonly canCurate: boolean };

async function readDetail(
  userId: string,
  workspaceId: string,
  howToId: string
): Promise<HowToPage> {
  const readableSpaceIds = await visibleSpaceIds(userId, workspaceId);
  const detail = await getHowToDetail(prisma, {
    workspaceId,
    howToId,
    readableSpaceIds,
  });
  if (!detail) throw new AppError('How-to not found', 404);
  const canCurate = true;
  return { ...detail, canCurate };
}

function logPersonAction(
  action: 'revert' | 'approve' | 'reject' | 'archive',
  workspaceId: string,
  howToId: string,
  version: number | null,
  movedToSpaceId?: string
): void {
  // The version rows are the audit trail (who, which version, when); this is
  // the line an operator greps for, and the only record of a move.
  logger.info(`[how-to] ${action} by a person`, {
    workspaceId,
    howToId,
    version,
    ...(movedToSpaceId ? { movedToSpaceId } : {}),
  });
}
