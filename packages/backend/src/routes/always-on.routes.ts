import { Router } from 'express';

import {
  createAlwaysOnRule,
  deleteAlwaysOnRule,
  listAlwaysOnRules,
} from '@/controllers/always-on.controller';
import {
  alwaysOnRuleIdParamsSchema,
  alwaysOnWorkspaceParamsSchema,
  createAlwaysOnRuleSchema,
} from '@/lib/validations/always-on.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const router = Router({ mergeParams: true });

router.get(
  '/',
  validateSchema(alwaysOnWorkspaceParamsSchema, 'params'),
  listAlwaysOnRules
);

router.post(
  '/',
  validateSchema(alwaysOnWorkspaceParamsSchema, 'params'),
  validateSchema(createAlwaysOnRuleSchema, 'body'),
  createAlwaysOnRule
);

router.delete(
  '/:ruleId',
  validateSchema(alwaysOnRuleIdParamsSchema, 'params'),
  deleteAlwaysOnRule
);

export default router;
