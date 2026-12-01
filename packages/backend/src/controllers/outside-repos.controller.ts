/**
 * Work outside a repo: which Space, if
 * any, receives agent sessions that run in a folder with no git remote.
 *
 * Stored as one reserved `RepoBinding`, not a column. Its origin is
 * `OUTSIDE_REPOS_ORIGIN`, and the CLI's hooks use that key as the session's
 * origin in such a folder. Every path a bound repo takes (the hooks' local
 * gate, the scope ladder's rung 1, capture scope, session rows, guardrails,
 * pause, the fleet's stats) then works for these folders with no new rung.
 *
 * Off is "no row". The row exists only while it points at a Space, so
 * the CLI's allowlist holds the key exactly when the setting is on. Deleting
 * the Space deletes the row (`space.service.ts` `deleteSpace`), and the
 * generic repo-binding endpoints refuse the key, so this controller is its only
 * writer.
 *
 * Turning it on decides that sessions outside a repo send their prompts to Harbor.
 */
import { ContextScopeLevel } from '@prisma/client';
import { Response } from 'express';

import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import { asyncHandler } from '@/middleware/async-handler';
import { AppError } from '@/middleware/error-handler';
import {
  OUTSIDE_REPOS_DISPLAY_NAME,
  OUTSIDE_REPOS_ORIGIN,
} from '@/utils/origin-url';

export interface OutsideReposSetting {
  /** The Space that receives work outside a repo; null when Off. */
  spaceId: string | null;
  space: { id: string; name: string; icon: string | null } | null;
}

const OFF: OutsideReposSetting = { spaceId: null, space: null };

async function readSetting(workspaceId: string): Promise<OutsideReposSetting> {
  const row = await prisma.repoBinding.findUnique({
    where: {
      workspaceId_originUrl: { workspaceId, originUrl: OUTSIDE_REPOS_ORIGIN },
    },
    select: {
      spaceId: true,
      space: { select: { id: true, name: true, icon: true } },
    },
  });
  // A row with no Space is Off: the hooks only see the key through the
  // repo-bindings list, which leaves such a row out.
  if (!row?.space) return OFF;
  return { spaceId: row.space.id, space: row.space };
}

export const getOutsideRepos = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    res.json({ success: true, data: await readSetting(workspaceId) });
  }
);

export const setOutsideRepos = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    const userId = req.user!.id;
    const { spaceId } = req.body as { spaceId: string | null };

    if (spaceId === null) {
      await prisma.repoBinding.deleteMany({
        where: { workspaceId, originUrl: OUTSIDE_REPOS_ORIGIN },
      });
      res.json({ success: true, data: OFF });
      return;
    }

    const space = await prisma.space.findFirst({
      where: { id: spaceId, workspaceId },
      select: { id: true },
    });
    if (!space) {
      throw new AppError('That Space is not in this workspace', 404);
    }

    await prisma.repoBinding.upsert({
      where: {
        workspaceId_originUrl: { workspaceId, originUrl: OUTSIDE_REPOS_ORIGIN },
      },
      create: {
        workspaceId,
        originUrl: OUTSIDE_REPOS_ORIGIN,
        displayName: OUTSIDE_REPOS_DISPLAY_NAME,
        // No file distribution: there is no repo to write a context block into.
        syncEnabled: false,
        createdById: userId,
        manageScopeLevel: ContextScopeLevel.WORKSPACE,
        spaceId: space.id,
      },
      update: { spaceId: space.id },
    });

    res.json({ success: true, data: await readSetting(workspaceId) });
  }
);
