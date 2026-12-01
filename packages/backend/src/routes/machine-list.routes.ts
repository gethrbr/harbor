import { Router } from 'express';
import { z } from 'zod';

import { listMachineVersions } from '@/controllers/machine-report.controller';
import { entityId } from '@/lib/validations/common.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const paramsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

const router = Router({ mergeParams: true });

/**
 * Which harborloop each of this workspace's machines last reported: the one
 * question `/guardrails` asks, because a CLI older than the enforcing version
 * refuses nothing however the page reads.
 *
 * Answers only the version, with no hostname and no person.
 */
router.get('/', validateSchema(paramsSchema, 'params'), listMachineVersions);

export default router;
