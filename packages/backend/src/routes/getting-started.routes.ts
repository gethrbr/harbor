/** `GET /v1/workspaces/:workspaceId/context/getting-started`: the first-run checklist. */

import { Router } from 'express';
import { z } from 'zod';

import {
  acknowledgeSpaces,
  getGettingStarted,
} from '@/controllers/getting-started.controller';
import { entityId } from '@/lib/validations/common.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const gettingStartedParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

const router = Router({ mergeParams: true });

router.get(
  '/',
  validateSchema(gettingStartedParamsSchema, 'params'),
  getGettingStarted
);

/**
 * "General is enough for now" on the Spaces step. The same gate as the
 * read: the answer belongs to the checklist, and only the person who can see
 * the checklist can give it. It writes nothing but their own preference.
 */
router.post(
  '/spaces-acknowledged',
  validateSchema(gettingStartedParamsSchema, 'params'),
  acknowledgeSpaces
);

export default router;
