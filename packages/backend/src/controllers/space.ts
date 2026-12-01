import { Response } from 'express';

import { AuthRequest } from '@/lib/types/auth';
import { asyncHandler } from '@/middleware/async-handler';
import { serviceRegistry } from '@/services/service-registry';

export const createSpace = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { name, description, icon, prompt } = req.body;
    const { workspaceId } = req.params;

    const space = await serviceRegistry
      .getSpaceService()
      .createSpace(req.user!.id, {
        workspaceId,
        name,
        description,
        icon,
        prompt,
      });

    res.status(201).json(space);
  }
);

export const getSpace = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { spaceId } = req.params;
    const space = await serviceRegistry
      .getSpaceService()
      .getSpaceById(spaceId, req.user!.id);
    res.status(200).json(space);
  }
);

export const updateSpace = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { spaceId } = req.params;
    const space = await serviceRegistry
      .getSpaceService()
      .updateSpace(spaceId, req.user!.id, req.body);

    res.status(200).json({
      success: true,
      data: space,
    });
  }
);

export const deleteSpace = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { spaceId } = req.params;
    await serviceRegistry.getSpaceService().deleteSpace(spaceId);

    res.status(200).json({
      success: true,
      data: {},
    });
  }
);

// Who is in a Space lives in the hosted edition's controllers.

// Space access is changed through the workspace-scoped access endpoints.
