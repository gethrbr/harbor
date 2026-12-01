import { Router } from 'express';

import {
  getKgManifest,
  getKgWorkspaceManifest,
  listKgSpaces,
} from '@/controllers/kg.controller';

const router = Router();

router.get('/spaces', listKgSpaces);
router.get('/spaces/:spaceId/manifest', getKgManifest);
// Aliases of both, for a web app built before the rename.
router.get('/projects', listKgSpaces);
router.get('/projects/:spaceId/manifest', getKgManifest);
// Access is checked in the handler, and each atom is then kept only if its
// Space is one the caller reaches.
router.get('/workspaces/:workspaceId/manifest', getKgWorkspaceManifest);

export default router;
