import { Router } from 'express';
import { z } from 'zod';

import { getMemoryWeekHandler } from '@/controllers/memory-week.controller';
import { entityId } from '@/lib/validations/common.validation';
import { validateSchema } from '@/lib/validations/validate-schema';
import { MAX_UTC_OFFSET_MINUTES } from '@/services/memory-week.service';

const memoryWeekParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

/** `?utcOffset=`: minutes east of UTC on the viewer's clock (UTC+2 is 120). */
export const memoryWeekQuerySchema = z.object({
  utcOffset: z.coerce
    .number()
    .int()
    .min(-MAX_UTC_OFFSET_MINUTES)
    .max(MAX_UTC_OFFSET_MINUTES)
    .optional(),
});

const router = Router({ mergeParams: true });

// Readable by anyone in the workspace, like the meter: shared counts follow
// the viewer's readable Spaces, and learnings are the viewer's own.
router.get(
  '/',
  validateSchema(memoryWeekParamsSchema, 'params'),
  validateSchema(memoryWeekQuerySchema, 'query'),
  getMemoryWeekHandler
);

export default router;
