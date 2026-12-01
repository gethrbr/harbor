import { Router } from 'express';
import { z } from 'zod';

import {
  dismissUnansweredQuestionHandler,
  listUnansweredQuestions,
  restoreUnansweredQuestionHandler,
} from '@/controllers/unanswered-questions.controller';
import { entityId } from '@/lib/validations/common.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const paramsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

const querySchema = z.object({
  // Bounded at 180 because that is the archive's horizon - a larger window
  // would quietly return less than it promises, which is the whole failure
  // `served-window.service.ts` exists to prevent.
  windowDays: z.coerce.number().int().min(1).max(180).optional(),
});

/**
 * A group's `key`: its folded words, as the list sent them. Bounded because it
 * is hashed, never stored, so the cap only limits what a request can carry.
 */
const dismissalSchema = z.object({
  key: z.string().trim().min(1).max(4000),
});

const router = Router({ mergeParams: true });

// What this workspace's agents asked and nobody had written down.
// Workspace-scoped and session-authed, beside the maintenance queues: these are
// the workspace's own search words, and they are shown to people, never to agents.
router.get(
  '/',
  validateSchema(paramsSchema, 'params'),
  validateSchema(querySchema, 'query'),
  listUnansweredQuestions
);

// Dismiss a group for the whole workspace, and its Undo.
router.post(
  '/dismissals',
  validateSchema(paramsSchema, 'params'),
  validateSchema(dismissalSchema, 'body'),
  dismissUnansweredQuestionHandler
);

router.delete(
  '/dismissals',
  validateSchema(paramsSchema, 'params'),
  validateSchema(dismissalSchema, 'query'),
  restoreUnansweredQuestionHandler
);

export default router;
