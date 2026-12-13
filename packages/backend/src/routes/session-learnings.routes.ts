import { Router } from 'express';

import {
  getSessionLearnings,
  linkLearnings,
  undoLearning,
} from '@/controllers/session-learnings.controller';
import {
  sessionLearningsLinkBodySchema,
  sessionLearningsParamsSchema,
  sessionLearningsQuerySchema,
  sessionLearningUndoParamsSchema,
} from '@/lib/validations/session-learnings.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

/** What Harbor learned from a chat's sessions, the caller's own only. See the controller. */
const router = Router({ mergeParams: true });

router.get(
  '/',
  validateSchema(sessionLearningsParamsSchema, 'params'),
  validateSchema(sessionLearningsQuerySchema, 'query'),
  getSessionLearnings
);

// Tie what an agent saved in a chat Harbor ran to that chat (see the controller).
router.post(
  '/link',
  validateSchema(sessionLearningsParamsSchema, 'params'),
  validateSchema(sessionLearningsLinkBodySchema, 'body'),
  linkLearnings
);

// Undo in the chat: the caller's own learning only (see the controller).
router.post(
  '/:learningId/undo',
  validateSchema(sessionLearningUndoParamsSchema, 'params'),
  undoLearning
);

export default router;
