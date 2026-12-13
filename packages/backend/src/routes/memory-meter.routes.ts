import { Router } from 'express';
import { z } from 'zod';

import { getMemoryMeterHandler } from '@/controllers/memory-meter.controller';
import { entityId } from '@/lib/validations/common.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const memoryMeterParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

const router = Router({ mergeParams: true });

// Readable by anyone in the workspace, like `/impact`: shared counts follow the
// viewer's readable Spaces, and learnings are the viewer's own.
router.get(
  '/',
  validateSchema(memoryMeterParamsSchema, 'params'),
  getMemoryMeterHandler
);

export default router;
