import { Router } from 'express';

import {
  archiveFact,
  bulkRescopeFacts,
  bulkUpdateFactStatus,
  createFact,
  listFacts,
  updateFact,
} from '@/controllers/fact.controller';
import {
  bulkFactRescopeSchema,
  bulkFactStatusSchema,
  createFactSchema,
  listFactsQuerySchema,
  factIdParamsSchema,
  factParamsSchema,
  updateFactSchema,
} from '@/lib/validations/fact.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const router = Router({ mergeParams: true });

router.get(
  '/',
  validateSchema(factParamsSchema, 'params'),
  validateSchema(listFactsQuerySchema, 'query'),
  listFacts
);

router.patch(
  '/bulk-status',
  validateSchema(factParamsSchema, 'params'),
  validateSchema(bulkFactStatusSchema, 'body'),
  bulkUpdateFactStatus
);

router.patch(
  '/bulk-rescope',
  validateSchema(factParamsSchema, 'params'),
  validateSchema(bulkFactRescopeSchema, 'body'),
  bulkRescopeFacts
);

router.post(
  '/',
  validateSchema(factParamsSchema, 'params'),
  validateSchema(createFactSchema, 'body'),
  createFact
);

router.patch(
  '/:memoryId',
  validateSchema(factIdParamsSchema, 'params'),
  validateSchema(updateFactSchema, 'body'),
  updateFact
);

router.delete(
  '/:memoryId',
  validateSchema(factIdParamsSchema, 'params'),
  archiveFact
);

export default router;
