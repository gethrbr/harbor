import { Router } from 'express';

import {
  createRepoBinding,
  createRepoBindingsBulk,
  deleteRepoBinding,
  getContextBundle,
  importRepoRules,
  listRepoBindings,
  resolveRepoBinding,
  toggleRepoBindingSync,
  updateRepoBinding,
} from '@/controllers/repo-binding.controller';
import {
  bulkCreateRepoBindingSchema,
  contextBundleQuerySchema,
  createRepoBindingSchema,
  importRulesSchema,
  repoBindingIdParamsSchema,
  repoBindingParamsSchema,
  resolveQuerySchema,
  toggleSyncSchema,
  updateRepoBindingSchema,
} from '@/lib/validations/repo-binding.validation';
import { validateSchema } from '@/lib/validations/validate-schema';
import { rulesImportRateLimiter } from '@/middleware/ai-rate-limit';

const router = Router({ mergeParams: true });

router.get(
  '/',
  validateSchema(repoBindingParamsSchema, 'params'),
  listRepoBindings
);

router.get(
  '/resolve',
  validateSchema(repoBindingParamsSchema, 'params'),
  validateSchema(resolveQuerySchema, 'query'),
  resolveRepoBinding
);

router.get(
  '/context-bundle',
  validateSchema(repoBindingParamsSchema, 'params'),
  validateSchema(contextBundleQuerySchema, 'query'),
  getContextBundle
);

router.post(
  '/',
  validateSchema(repoBindingParamsSchema, 'params'),
  validateSchema(createRepoBindingSchema, 'body'),
  createRepoBinding
);

// Fleet onboarding's bulk-bind endpoint.
router.post(
  '/bulk',
  validateSchema(repoBindingParamsSchema, 'params'),
  validateSchema(bulkCreateRepoBindingSchema, 'body'),
  createRepoBindingsBulk
);

router.put(
  '/:id',
  validateSchema(repoBindingIdParamsSchema, 'params'),
  validateSchema(updateRepoBindingSchema, 'body'),
  updateRepoBinding
);

router.patch(
  '/:id/sync',
  validateSchema(repoBindingIdParamsSchema, 'params'),
  validateSchema(toggleSyncSchema, 'body'),
  toggleRepoBindingSync
);

router.delete(
  '/:id',
  validateSchema(repoBindingIdParamsSchema, 'params'),
  deleteRepoBinding
);

// `harbor init` sends the repo's CLAUDE.md and
// AGENTS.md once; their rules wait in /review. Spends model calls, so limited.
router.post(
  '/:id/import-rules',
  validateSchema(repoBindingIdParamsSchema, 'params'),
  validateSchema(importRulesSchema, 'body'),
  rulesImportRateLimiter,
  importRepoRules
);

export default router;
