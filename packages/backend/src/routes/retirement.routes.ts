import { Router } from 'express';
import { z } from 'zod';

import { listRetirements } from '@/controllers/retirement.controller';
import { entityId } from '@/lib/validations/common.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const retirementParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

const router = Router({ mergeParams: true });

// What subject-death decided about this workspace's rules, and why.
// Workspace-scoped and session-authed, beside the loop table: a receipt is about
// the company's corpus, not about one person's session.
router.get(
  '/',
  validateSchema(retirementParamsSchema, 'params'),
  listRetirements
);

export default router;
