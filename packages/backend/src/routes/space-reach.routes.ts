import { Router } from 'express';
import { z } from 'zod';

import { getSpaceReach } from '@/controllers/space-reach.controller';
import { entityId } from '@/lib/validations/common.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const paramsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

const router = Router({ mergeParams: true });

// Repos per Space, the arithmetic a re-scope's sentence is made
// of. Core; it keeps the fleet's old address so
// the hosted web app and this server agree during a deploy.
router.get('/', validateSchema(paramsSchema, 'params'), getSpaceReach);

export default router;
