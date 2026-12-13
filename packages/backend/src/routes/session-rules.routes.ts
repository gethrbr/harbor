import { Router } from 'express';

import {
  getRuleOrigins,
  getSessionRules,
} from '@/controllers/session-rules.controller';
import { ruleOriginsQuerySchema } from '@/lib/validations/rule-origins.validation';
import {
  sessionLearningsParamsSchema,
  sessionLearningsQuerySchema,
} from '@/lib/validations/session-learnings.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

/**
 * The rules a chat got and whether anything says the agent broke them, the
 * caller's own sessions only. The same `?sessionIds=` as session-learnings.
 */
const router = Router({ mergeParams: true });

router.get(
  '/',
  validateSchema(sessionLearningsParamsSchema, 'params'),
  validateSchema(sessionLearningsQuerySchema, 'query'),
  getSessionRules
);

/** The chat each named rule was learned in (the caller's own captures). */
router.get(
  '/origins',
  validateSchema(sessionLearningsParamsSchema, 'params'),
  validateSchema(ruleOriginsQuerySchema, 'query'),
  getRuleOrigins
);

export default router;
