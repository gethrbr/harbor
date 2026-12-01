import { Router } from 'express';

import { createSpace } from '@/controllers/space';
import {
  getUserWorkspaces,
  getWorkspaceSpaces,
  updateWorkspace,
} from '@/controllers/workspace';
import { createSpaceSchema } from '@/lib/validations/space.validation';
import { validateSchema } from '@/lib/validations/validate-schema';
import {
  getWorkspaceSchema,
  updateWorkspaceSchema,
} from '@/lib/validations/workspace.validation';

const router = Router();

// Workspace routes
router.get('/', getUserWorkspaces);

// The workspace's name, description and icon.
router.put(
  '/:workspaceId',
  validateSchema(getWorkspaceSchema, 'params'),
  validateSchema(updateWorkspaceSchema, 'body'),
  updateWorkspace
);

// Space routes
router.get(
  '/:workspaceId/spaces',
  validateSchema(getWorkspaceSchema, 'params'),
  getWorkspaceSpaces
);
// The alias released CLIs list Spaces through.
router.get(
  '/:workspaceId/projects',
  validateSchema(getWorkspaceSchema, 'params'),
  getWorkspaceSpaces
);

// @route POST /workspaces/:workspaceId/spaces
// @desc Create a new Space in the workspace
router.post(
  '/:workspaceId/spaces',
  validateSchema(getWorkspaceSchema, 'params'),
  validateSchema(createSpaceSchema, 'body'),
  createSpace
);
// The alias released CLIs create Spaces through.
router.post(
  '/:workspaceId/projects',
  validateSchema(getWorkspaceSchema, 'params'),
  validateSchema(createSpaceSchema, 'body'),
  createSpace
);

export default router;
