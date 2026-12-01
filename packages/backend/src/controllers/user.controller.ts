import { Prisma } from '@prisma/client';
import { Response } from 'express';

import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { asyncHandler } from '@/middleware/async-handler';
import { readAgentAccessBlock } from '@/services/security-logger.service';
import { serviceRegistry } from '@/services/service-registry';

/**
 * The signed-in person's own profile: `/users/me` in every edition.
 */

/** Stored preferences with the request's on top, one level deep. */
async function mergedPreferences(
  userId: string,
  preferences: unknown
): Promise<Prisma.JsonObject | null> {
  const currentUser = await serviceRegistry.getUserService().getUser(userId);
  if (!currentUser) return null;
  const current = (currentUser.preferences as Prisma.JsonObject | null) ?? {};
  return {
    ...current,
    ...((preferences as Prisma.JsonObject | undefined) ?? {}),
  };
}

/** `GET /users/me`. */
export const getCurrentUser = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    try {
      const user = await serviceRegistry.getUserService().getUser(userId);

      if (!user) {
        return res.status(404).json({ message: 'User not found' });
      }

      // #71b: an automatic block leaves the web sign-in alone, so this is
      // where the person learns their agents are cut off, and why.
      const agentAccessBlock = await readAgentAccessBlock(prisma, userId);
      res.status(200).json({ ...user, agentAccessBlock });
    } catch (error) {
      logger.error('Error in getCurrentUser:', error);
      return res
        .status(500)
        .json({ message: 'An error occurred while fetching or creating user' });
    }
  }
);

/** `PATCH /users/me`: name and preferences. */
export const updateUser = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const preferences = await mergedPreferences(userId, req.body.preferences);
    if (!preferences) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Named fields, never `{ ...req.body }`. `validateSchema` strips unknown
    // keys so the spread was not exploitable on its own - but it meant that
    // adding any field to `updateUserSchema` which the service happens to write
    // would silently reopen the identity hole, with no change here and no
    // signal. A spread into a write is not a shortcut, it is a standing bet on
    // a schema staying narrow.
    const { name } = req.body;
    const updatedUser = await serviceRegistry
      .getUserService()
      .updateUser(userId, { name, preferences });

    res.status(200).json(updatedUser);
  }
);

/** `PATCH /users/me/preferences`. */
export const updatePreferences = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const preferences = await mergedPreferences(userId, req.body.preferences);
    if (!preferences) {
      return res.status(404).json({ message: 'User not found' });
    }

    const updatedUser = await serviceRegistry
      .getUserService()
      .updateUser(userId, { preferences });

    res.status(200).json(updatedUser);
  }
);
