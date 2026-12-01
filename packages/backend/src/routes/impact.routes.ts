import { Router } from 'express';
import { z } from 'zod';

import { getImpactHandler } from '@/controllers/impact.controller';
import { entityId } from '@/lib/validations/common.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const impactParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

const router = Router({ mergeParams: true });

// Readable by anyone in the workspace, like `/brain-impact`: the service resolves every label
// through `visibleScopeArms` and leaves unreadable rules out of the counts.
router.get('/', validateSchema(impactParamsSchema, 'params'), getImpactHandler);

export default router;
