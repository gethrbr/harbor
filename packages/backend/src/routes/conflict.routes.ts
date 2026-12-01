import { Router } from 'express';

import {
  draftConflictMerge,
  getConflictTelemetry,
  listConflicts,
  resolveConflict,
} from '@/controllers/conflict.controller';
import {
  conflictIdParamsSchema,
  listConflictsQuerySchema,
  resolveConflictSchema,
} from '@/lib/validations/conflict.validation';
import { workspaceParamsSchema } from '@/lib/validations/convention.validation';
import { validateSchema } from '@/lib/validations/validate-schema';
import {
  aiMessageRateLimiter,
  approvalRateLimiter,
} from '@/middleware/ai-rate-limit';

const router = Router({ mergeParams: true });

// The conflicts list and the resolve endpoint.
router.get(
  '/',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(listConflictsQuerySchema, 'query'),
  listConflicts
);

// Rubber-stamp telemetry (measure-only). A static path, declared before any
// `/:conflictId` route so it can never be shadowed by a param match.
router.get(
  '/telemetry',
  validateSchema(workspaceParamsSchema, 'params'),
  getConflictTelemetry
);

router.post(
  '/:conflictId/resolve',
  validateSchema(conflictIdParamsSchema, 'params'),
  validateSchema(resolveConflictSchema, 'body'),
  approvalRateLimiter,
  resolveConflict
);

// The merge draft. POST because it spends tokens, not because it writes -
// nothing in the graph changes until the owner posts the body back to
// `/resolve`. `aiMessageRateLimiter`, not `approvalRateLimiter`: the cost being
// throttled here is the model call, and a reviewer clicking Merge on three
// conflicts in a minute is normal use of the queue.
router.post(
  '/:conflictId/merge-draft',
  validateSchema(conflictIdParamsSchema, 'params'),
  aiMessageRateLimiter,
  draftConflictMerge
);

export default router;
