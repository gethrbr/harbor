import { Router } from 'express';

import {
  approveHowToRevisionHandler,
  archiveHowToHandler,
  getHowTo,
  listHeldHowToEditsHandler,
  listHowToPages,
  rejectHowToRevisionHandler,
  revertHowToHandler,
} from '@/controllers/how-to.controller';
import {
  approveHowToRevisionBodySchema,
  howToListParamsSchema,
  howToParamsSchema,
  howToRevisionParamsSchema,
  revertHowToBodySchema,
} from '@/lib/validations/how-to.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

/**
 * The app's side of how-tos. Agents write them through the MCP
 * proxy; a person reads them here and, with `knowledge.curate` on the page's
 * Space (checked in the controller), puts a version back, lets a held edit
 * through (into another Space, with curate there too) or declines it, or
 * removes the page.
 */
const router = Router({ mergeParams: true });

router.get(
  '/',
  validateSchema(howToListParamsSchema, 'params'),
  listHowToPages
);

// Before `/:howToId`, or "held" would be read as an id.
router.get(
  '/held',
  validateSchema(howToListParamsSchema, 'params'),
  listHeldHowToEditsHandler
);

router.get('/:howToId', validateSchema(howToParamsSchema, 'params'), getHowTo);

router.post(
  '/:howToId/revert',
  validateSchema(howToParamsSchema, 'params'),
  validateSchema(revertHowToBodySchema, 'body'),
  revertHowToHandler
);

router.post(
  '/:howToId/revisions/:version/approve',
  validateSchema(howToRevisionParamsSchema, 'params'),
  validateSchema(approveHowToRevisionBodySchema, 'body'),
  approveHowToRevisionHandler
);

router.post(
  '/:howToId/revisions/:version/reject',
  validateSchema(howToRevisionParamsSchema, 'params'),
  rejectHowToRevisionHandler
);

router.post(
  '/:howToId/archive',
  validateSchema(howToParamsSchema, 'params'),
  archiveHowToHandler
);

export default router;
