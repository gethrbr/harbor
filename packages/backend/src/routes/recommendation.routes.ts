import { Router } from 'express';

import {
  approveRecommendation,
  bulkApproveRecommendations,
  bulkDismissRecommendations,
  dismissRecommendation,
  getRecommendation,
  getRecommendationContradictions,
  getRecommendationCount,
  listRecommendations,
  routeRecommendationToOwner,
} from '@/controllers/recommendation.controller';
import { workspaceParamsSchema } from '@/lib/validations/convention.validation';
import {
  approveRecommendationSchema,
  bulkApproveRecommendationsSchema,
  bulkDismissRecommendationsSchema,
  contradictionsQuerySchema,
  listRecommendationsQuerySchema,
  recommendationIdParamsSchema,
  routeToOwnerSchema,
} from '@/lib/validations/recommendation.validation';
import { validateSchema } from '@/lib/validations/validate-schema';
import { approvalRateLimiter } from '@/middleware/ai-rate-limit';

const router = Router({ mergeParams: true });

router.get(
  '/',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(listRecommendationsQuerySchema, 'query'),
  listRecommendations
);

router.get(
  '/count',
  validateSchema(workspaceParamsSchema, 'params'),
  getRecommendationCount
);

// Registered ABOVE `/:recommendationId`, and it must stay there. Express
// matches in declaration order, so below the param route this path would be
// swallowed as a recommendation whose id is the literal string "bulk-approve" -
// a 400 from the cuid check, on the endpoint whose whole job is to stop a
// reviewer's bulk gesture from failing. Same reason `/bulk-status` sits above
// `/:conventionId` in `convention.routes.ts`.
//
// The rate limiter (60/min) costs a 50-row selection one token, not 50, so a
// single click on a large queue cannot exhaust an honest reviewer's budget.
router.post(
  '/bulk-approve',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(bulkApproveRecommendationsSchema, 'body'),
  approvalRateLimiter,
  bulkApproveRecommendations
);

// Kept above `/:recommendationId` alongside `bulk-approve`, and worth being
// precise about why, because the neighbour's comment overstates it: as this file
// stands the placement is INSURANCE, not what protects the path. Nothing here
// can shadow a POST to `/bulk-dismiss` - the only single-segment param route is
// a GET, and every param POST (`/:recommendationId/approve`, `…/dismiss`) is two
// segments deep. Moving this below them changes nothing today. It starts
// mattering the moment somebody adds a `POST /:recommendationId`, which would
// bind the literal string "bulk-dismiss" and answer a 400 from the cuid check -
// so both bulk routes stay up here, where that addition cannot reach them.
// `src/__tests__/routes/recommendation-bulk-routes.test.ts` pins the absence.
//
// The limiter is the
// same 60/min and a 50-row selection now costs ONE token instead of 50 - the
// old fan-out could exhaust an honest reviewer's budget with a single click.
router.post(
  '/bulk-dismiss',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(bulkDismissRecommendationsSchema, 'body'),
  approvalRateLimiter,
  bulkDismissRecommendations
);

router.get(
  '/:recommendationId',
  validateSchema(recommendationIdParamsSchema, 'params'),
  getRecommendation
);

// Preview contradiction candidates for the approve dialog. Rate-limited like
// the approvals it serves: each open asks a model about up to ten rules.
router.get(
  '/:recommendationId/contradictions',
  validateSchema(recommendationIdParamsSchema, 'params'),
  validateSchema(contradictionsQuerySchema, 'query'),
  approvalRateLimiter,
  getRecommendationContradictions
);

// Approve / dismiss.
router.post(
  '/:recommendationId/approve',
  validateSchema(recommendationIdParamsSchema, 'params'),
  validateSchema(approveRecommendationSchema, 'body'),
  approvalRateLimiter,
  approveRecommendation
);

// The third choice beside approve and dismiss: file this proposal against
// the rule it contradicts and let that rule's owner decide.
//
// Gated exactly like its two neighbours: workspace access here, and the
// per-scope `knowledge.publish` check downstream in `proposal-review.service`
// against the proposal's OWN scope (the dismiss reading, not the approve one -
// routing lands no atom, so there is no target scope to ask about).
router.post(
  '/:recommendationId/route-to-owner',
  validateSchema(recommendationIdParamsSchema, 'params'),
  validateSchema(routeToOwnerSchema, 'body'),
  approvalRateLimiter,
  routeRecommendationToOwner
);

router.post(
  '/:recommendationId/dismiss',
  validateSchema(recommendationIdParamsSchema, 'params'),
  approvalRateLimiter,
  dismissRecommendation
);

export default router;
