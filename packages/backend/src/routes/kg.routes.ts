import { Router } from 'express';
import { z } from 'zod';

import {
  getKgManifest,
  getKgWorkspaceManifest,
  listKgSpaces,
} from '@/controllers/kg.controller';
import {
  emptyQuerySchema,
  entityId,
} from '@/lib/validations/common.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const router = Router();

const spaceParams = z.object({ spaceId: entityId('Invalid space ID') });
const workspaceParams = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

// None of these reads a query string, so none is accepted.
const noQuery = validateSchema(emptyQuerySchema, 'query');
const manifest = [
  validateSchema(spaceParams, 'params'),
  noQuery,
  getKgManifest,
];

router.get('/spaces', noQuery, listKgSpaces);
router.get('/spaces/:spaceId/manifest', ...manifest);
// Aliases of both, for a web app built before the rename.
router.get('/projects', noQuery, listKgSpaces);
router.get('/projects/:spaceId/manifest', ...manifest);
// Access is checked in the handler, and each atom is then kept only if its
// Space is one the caller reaches.
router.get(
  '/workspaces/:workspaceId/manifest',
  validateSchema(workspaceParams, 'params'),
  noQuery,
  getKgWorkspaceManifest
);

export default router;
