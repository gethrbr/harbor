import { ContextScopeLevel } from '@prisma/client';
import { z } from 'zod';

import {
  MAX_LEARNING_BODY_CHARS,
  MIN_LEARNING_BODY_CHARS,
} from '@/lib/constants/learning-body';

import { entityId } from './common.validation';

// DERIVED from Prisma, never hand-copied. A hand-written list keeps
// accepting a value the schema dropped, which turns a rejected write into a
// query-engine 500 instead of a 400.
const scopeLevelSchema = z.nativeEnum(ContextScopeLevel);

export const recommendationIdParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
  recommendationId: entityId('Invalid recommendation ID'),
});

export const listRecommendationsQuerySchema = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'DISMISSED']).optional(),
  type: z.preprocess(
    (value) => value,
    z.enum(['CONVENTION', 'PATTERN', 'GOTCHA', 'PREFERENCE', 'FACT']).optional()
  ),
  // A PREFERENCE row surfaces only to its originator, with no bypass for anyone else.
  // The schema is not `.strict()`, so an unknown param is ignored, not rejected.
});

/**
 * The body of `POST /:recommendationId/route-to-owner`.
 *
 * `incumbentId` is a raw `Convention.id`, and it must stay raw.
 * `recordAutoContradiction` looks the incumbent up by that id, so passing it
 * through `conventionAtomKey()` first finds nothing and returns `null` with no
 * error. It is the same id `ContradictionCandidate.id` carries.
 */
export const routeToOwnerSchema = z.object({
  incumbentId: entityId('Invalid incumbent convention ID'),
});

export const contradictionsQuerySchema = z.object({
  // Same ceiling the approve body below uses - this preview is asked about the
  // exact text the dialog is about to submit, so a narrower cap here rejects
  // conventions that approve would have accepted.
  body: z
    .string()
    .max(
      MAX_LEARNING_BODY_CHARS,
      `Body must be at most ${MAX_LEARNING_BODY_CHARS} characters`
    )
    .optional(),
  scopeLevel: scopeLevelSchema.optional(),
  spaceId: entityId('Invalid space ID').optional(),
});

/**
 * The edit fields one approve may carry.
 *
 * Shared by the single-row route and by every item of
 * `bulkApproveRecommendationsSchema`, because both reach the same writer
 * (`approveProposal` → `RecommendationService.approve`). Separate copies could
 * drift so that the bulk route accepts a body the single route rejects.
 */
const approveEditFields = {
  // Approving edits the recommendation's own body, which ingestion may have
  // written up to `MAX_LEARNING_BODY_CHARS`, so the cap here must match it.
  body: z
    .string()
    .min(
      MIN_LEARNING_BODY_CHARS,
      `Body must be at least ${MIN_LEARNING_BODY_CHARS} characters`
    )
    .max(
      MAX_LEARNING_BODY_CHARS,
      `Body must be at most ${MAX_LEARNING_BODY_CHARS} characters`
    )
    .optional(),
  name: z
    .string()
    .min(1, 'Name is required')
    .max(100, 'Name must be at most 100 characters')
    .optional(),
  description: z
    .string()
    .max(500, 'Description must be at most 500 characters')
    .optional(),
  content: z.string().min(1, 'Content is required').optional(),
  scopeLevel: scopeLevelSchema.optional(),
  spaceId: entityId('Invalid space ID').optional(),
} as const;

export const approveRecommendationSchema = z.object(approveEditFields);

/**
 * How many rows one bulk-approve request may carry.
 *
 * The cap is about REQUEST DURATION, not payload size. The handler approves
 * rows ONE AT A TIME on purpose (see `bulkApproveRecommendations`), so wall-clock
 * grows linearly with the count and the ceiling that matters is a 300 s idle
 * timeout on any proxy in front of the server. 50 sits an order of magnitude
 * inside it. A larger selection is
 * chunked by the client, which is also what stops one slow row from taking a
 * 200-row batch down with it.
 */
export const MAX_BULK_APPROVE_ITEMS = 50;

export const bulkApproveRecommendationsSchema = z.object({
  items: z
    .array(
      z.object({
        recommendationId: entityId('Invalid recommendation ID'),
        ...approveEditFields,
      })
    )
    .min(1, 'At least one recommendation is required')
    .max(
      MAX_BULK_APPROVE_ITEMS,
      `At most ${MAX_BULK_APPROVE_ITEMS} recommendations per request`
    )
    // A repeated id is a CLIENT bug, and it must not be reported as data.
    // The second copy would lose the PENDING claim in
    // `applyApprovedConventionTx` and come back as an ordinary per-row 404,
    // so a 10-row selection sent with one duplicate would render "approved 9,
    // 1 failed" and send the reviewer hunting for a row that is fine. A 400
    // names the real fault instead.
    .refine(
      (items) =>
        new Set(items.map((i) => i.recommendationId)).size === items.length,
      { message: 'Duplicate recommendationId in items' }
    ),
});

/**
 * How many rows one bulk-dismiss request may carry.
 *
 * Same number and reasoning as `MAX_BULK_APPROVE_ITEMS`: the handler dismisses
 * rows one at a time, so the ceiling that matters is request duration against
 * the load balancer's idle timeout, not payload size. A dismiss is lighter per
 * row than an approve (no convention mint, no contradiction scan).
 *
 * Its own constant, not an alias of the approve one, so changing one limit
 * does not change the other.
 */
export const MAX_BULK_DISMISS_ITEMS = 50;

/**
 * `recommendationIds`, not `items`. A dismiss carries no per-row payload:
 * there is nothing to edit and, unlike approve, no scope to honour - the row is
 * being discarded, so where it would have landed is irrelevant. Giving this the
 * approve body's shape would welcome a `scopeLevel` the handler must ignore, and
 * an accepted-but-ignored field is how a silent widening gets in.
 */
export const bulkDismissRecommendationsSchema = z.object({
  recommendationIds: z
    .array(entityId('Invalid recommendation ID'))
    .min(1, 'At least one recommendation is required')
    .max(
      MAX_BULK_DISMISS_ITEMS,
      `At most ${MAX_BULK_DISMISS_ITEMS} recommendations per request`
    )
    // Same rule as the approve body above: a second copy of an id loses the
    // PENDING claim in `RecommendationService.dismiss` and comes back as an
    // ordinary per-row 404, so one duplicate would render "dismissed 9, 1
    // failed" over a selection that is entirely fine.
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'Duplicate recommendationId in recommendationIds',
    }),
});
