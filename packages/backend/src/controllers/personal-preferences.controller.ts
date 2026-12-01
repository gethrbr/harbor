/**
 * "Your preferences" on the web app: the signed-in person's own list, and
 * delete (call 2).
 *
 * Every read and write here is keyed on `req.user.id` and nothing else.
 * There is no way to name a different user, so anyone sees and deletes only
 * their own preferences, the same as everyone. A preference is added by the
 * person's agent (`harbor_record_learning` with kind PREFERENCE), not here.
 */
import { Response } from 'express';

import { AuthRequest } from '@/lib/types/auth';
import { asyncHandler } from '@/middleware/async-handler';
import {
  deletePreference,
  listPreferences,
} from '@/services/personal-preferences.service';

export const listMyPreferences = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const owner = { workspaceId: req.params.workspaceId, userId: req.user!.id };
    const rows = await listPreferences(owner);
    res.json({
      success: true,
      data: rows.map((row) => ({
        id: row.id,
        content: row.content,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      })),
    });
  }
);

export const deleteMyPreference = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const owner = { workspaceId: req.params.workspaceId, userId: req.user!.id };
    const deleted = await deletePreference(owner, req.params.id);
    if (!deleted) {
      res
        .status(404)
        .json({ success: false, error: 'No such preference of yours' });
      return;
    }
    res.json({ success: true });
  }
);
