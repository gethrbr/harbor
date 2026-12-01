import { Router } from 'express';

import {
  getAtomUsageHandler,
  getCharBudget,
  getCiteRate,
  getContextEvents,
  getReviewCatches,
  getSpaceHome,
  setCharBudget,
} from '@/controllers/context-overview.controller';
import { setCharBudgetSchema } from '@/lib/validations/context-budget.validation';
import { spaceParamsSchema } from '@/lib/validations/context-space.validation';
import { workspaceParamsSchema } from '@/lib/validations/convention.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const router = Router({ mergeParams: true });

// The space home: the rules, how-tos and memories of one Space.
router.get(
  '/spaces/:spaceId',
  validateSchema(spaceParamsSchema, 'params'),
  getSpaceHome
);

// The cite-rate bar + the three-way serve split.
router.get(
  '/cite-rate',
  validateSchema(workspaceParamsSchema, 'params'),
  getCiteRate
);

// Per-atom served, cited and last-used, over the whole
// window rather than `/cite-rate`'s top-5 each way. Gated exactly like
// `/cite-rate`: readable by anyone in the workspace, which is precisely why the service resolves
// labels through `resolveAtoms` and drops personal PREFERENCE atoms rather than
// joining `kg_atoms` (whose `body` holds their verbatim text).
router.get(
  '/atom-usage',
  validateSchema(workspaceParamsSchema, 'params'),
  getAtomUsageHandler
);

router.get(
  '/events',
  validateSchema(workspaceParamsSchema, 'params'),
  getContextEvents
);

router.get(
  '/review-catches',
  validateSchema(workspaceParamsSchema, 'params'),
  getReviewCatches
);

// Char budget controls.
router.get(
  '/char-budget',
  validateSchema(workspaceParamsSchema, 'params'),
  getCharBudget
);

// How many characters of rules an agent is served.
router.put(
  '/char-budget',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(setCharBudgetSchema, 'body'),
  setCharBudget
);

export default router;
