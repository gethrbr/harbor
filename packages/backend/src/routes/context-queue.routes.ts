import { Router } from 'express';
import { z } from 'zod';

import { listContextQueues } from '@/controllers/context-queue.controller';
import { entityId } from '@/lib/validations/common.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const queueParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

const router = Router({ mergeParams: true });

// The pruning and verification lanes for the ten-minute week. Workspace-
// scoped and session-authed, beside the retirement receipts: a maintenance queue
// is about the company's corpus, not about one person's session.
router.get('/', validateSchema(queueParamsSchema, 'params'), listContextQueues);

export default router;
