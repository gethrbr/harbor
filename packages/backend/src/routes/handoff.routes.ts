import { Router } from 'express';
import { z } from 'zod';

import {
  cancelHandoffRoute,
  listHandoffs,
} from '@/controllers/handoff-page.controller';
import { entityId } from '@/lib/validations/common.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

/** The `/handoffs` page. Anyone in the workspace, for their own handoffs only. */
const router = Router({ mergeParams: true });

const workspaceParams = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});
const handoffParams = workspaceParams.extend({
  id: entityId('Invalid handoff ID'),
});

router.get('/', validateSchema(workspaceParams, 'params'), listHandoffs);

router.post(
  '/:id/cancel',
  validateSchema(handoffParams, 'params'),
  cancelHandoffRoute
);

export default router;
