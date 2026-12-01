import { Router } from 'express';
import { z } from 'zod';

import { postSyncReport } from '@/controllers/machine-report.controller';
import { entityId } from '@/lib/validations/common.validation';
import { syncReportSchema } from '@/lib/validations/machine-report.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const paramsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

const router = Router({ mergeParams: true });

/**
 * The write-report API. A machine posts a SCAN of its own disk; the map
 * reads it.
 *
 * The sibling of `/context/env-bundle`, and deliberately its mirror. That
 * endpoint answers *what should this person's machine hold*; this one answers
 * *what does it actually hold*. Two directions of one conversation, keyed by the
 * same thing - the authenticated user - so neither can be addressed at somebody
 * else.
 *
 * Access only. Reporting is not a privileged action; see the
 * controller's header.
 */
router.post(
  '/',
  validateSchema(paramsSchema, 'params'),
  validateSchema(syncReportSchema, 'body'),
  postSyncReport
);

export default router;
