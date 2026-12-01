import { Response } from 'express';

import { AuthRequest } from '@/lib/types/auth';
import { asyncHandler } from '@/middleware/async-handler';
import { serviceRegistry } from '@/services/service-registry';

export const getUserWorkspaces = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const workspaces = await serviceRegistry
      .getWorkspaceService()
      .getWorkspaces(userId!);
    res.status(200).json(workspaces);
  }
);

// Docs deleted: `getWorkspaceRecentDocs`, `searchWorkspaceDocs` and
// `searchInWorkspace` are GONE with their routes and with `DocService` itself.
// The last of the three outlived the `docs` table it queried; see
// `workspace.routes.ts` for why that was a 500 rather than an empty result.

export const updateWorkspace = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const workspaceId = req.params.workspaceId;
    const { name, description, icon } = req.body;

    // Update the workspace in our database
    const workspace = await serviceRegistry
      .getWorkspaceService()
      .updateWorkspace(workspaceId, {
        name,
        description,
        icon,
      });

    res.status(200).json(workspace);
  }
);

// `WorkspaceService.deleteWorkspace` and `.transferOwnership` have no HTTP
// controllers here. They are called server-side only, so the service methods
// stay.

export const getWorkspaceSpaces = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const workspaceId = req.params.workspaceId;
    const spaces = await serviceRegistry
      .getWorkspaceService()
      .getWorkspaceSpaces(workspaceId);
    res.status(200).json(spaces);
  }
);

// Who is in a workspace, and leaving it, are the hosted edition's handlers.
