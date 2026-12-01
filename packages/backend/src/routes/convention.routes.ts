import { Router } from 'express';

import {
  archiveConvention,
  bulkRescopeConventions,
  bulkUpdateConventionStatus,
  createConvention,
  getConvention,
  getConventionStats,
  listConventions,
  markConventionReviewed,
  updateConvention,
} from '@/controllers/convention.controller';
import {
  bulkConventionRescopeSchema,
  bulkConventionStatusSchema,
  conventionIdParamsSchema,
  createConventionSchema,
  listConventionsQuerySchema,
  updateConventionSchema,
  workspaceParamsSchema,
} from '@/lib/validations/convention.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const router = Router({ mergeParams: true });

router.get(
  '/',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(listConventionsQuerySchema, 'query'),
  listConventions
);

router.get(
  '/stats',
  validateSchema(workspaceParamsSchema, 'params'),
  getConventionStats
);

router.patch(
  '/bulk-status',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(bulkConventionStatusSchema, 'body'),
  bulkUpdateConventionStatus
);

router.patch(
  '/bulk-rescope',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(bulkConventionRescopeSchema, 'body'),
  bulkRescopeConventions
);

router.post(
  '/',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(createConventionSchema, 'body'),
  createConvention
);

router.get(
  '/:conventionId',
  validateSchema(conventionIdParamsSchema, 'params'),
  getConvention
);

router.patch(
  '/:conventionId',
  validateSchema(conventionIdParamsSchema, 'params'),
  validateSchema(updateConventionSchema, 'body'),
  updateConvention
);

// A person marks a live agent rule reviewed.
router.post(
  '/:conventionId/review',
  validateSchema(conventionIdParamsSchema, 'params'),
  markConventionReviewed
);

router.delete(
  '/:conventionId',
  validateSchema(conventionIdParamsSchema, 'params'),
  archiveConvention
);

export default router;
