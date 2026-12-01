import { ContextScopeLevel } from '@prisma/client';
import { z } from 'zod';

import {
  MAX_LEARNING_BODY_CHARS,
  MIN_LEARNING_BODY_CHARS,
} from '@/lib/constants/learning-body';

import { entityId } from './common.validation';
import { spaceIdsSchema, refineSpaceTargets } from './scope-targets.validation';

// DERIVED from Prisma, never hand-copied. A hand-written list keeps
// accepting a value the schema dropped, which turns a rejected write into a
// query-engine 500 instead of a 400.
const scopeLevelSchema = z.nativeEnum(ContextScopeLevel);

const CATEGORIES = [
  'CODING',
  'TESTING',
  'ARCHITECTURE',
  'TOOLING',
  'STYLE',
  'WORKFLOW',
  'OTHER',
] as const;

export const workspaceParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

export const conventionIdParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
  conventionId: entityId('Invalid convention ID'),
});

export const createConventionSchema = z
  .object({
    body: z
      .string()
      .min(
        MIN_LEARNING_BODY_CHARS,
        `Convention must be at least ${MIN_LEARNING_BODY_CHARS} characters`
      )
      .max(
        MAX_LEARNING_BODY_CHARS,
        `Convention must be at most ${MAX_LEARNING_BODY_CHARS} characters`
      ),
    category: z.enum(CATEGORIES),
    spaceId: entityId().optional(),
    // Reach is a SET on the wire too. Undeclared meant deleted,
    // not ignored; see `scope-targets.validation.ts`.
    spaceIds: spaceIdsSchema.optional(),
    scopeLevel: scopeLevelSchema.optional(),
    status: z.enum(['ACTIVE', 'DRAFT']).optional(),
  })
  .superRefine(refineSpaceTargets);

export const updateConventionSchema = z.object({
  // Must accept every body approve can store, or the rule drawer 400s on a
  // long row.
  body: z
    .string()
    .min(MIN_LEARNING_BODY_CHARS)
    .max(MAX_LEARNING_BODY_CHARS)
    .optional(),
  category: z.enum(CATEGORIES).optional(),
  status: z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED']).optional(),
  spaceId: entityId().nullable().optional(),
  // The scope dialog's write. An empty array is a legal value here: it is how
  // *Stop serving here* will remove the last target, and the service's
  // fk-coherence check is what refuses PROJECT-with-no-target, loudly.
  spaceIds: spaceIdsSchema.optional(),
  scopeLevel: scopeLevelSchema.optional(),
  // Owner reassignment. `null` explicitly un-owns the row
  // (the person chose "Unowned" in the picker); omitting the field leaves owner
  // untouched. The controller appends OWNER_CHANGE only when the value
  // actually transitions.
  ownerId: entityId().nullable().optional(),
  // Manual "I reviewed this" stamp. The picker passes ISO
  // string; we accept it as a Date via z.coerce. The Refine verb's stale
  // digest reads this field.
  lastReviewedAt: z.coerce.date().nullable().optional(),
  // The day the rule stops being true, set in the rule
  // drawer. `null` clears it (the rule never expires); omitting leaves it. The
  // daily expiry sweep archives the rule once it passes, so a date already gone
  // is refused: it would retire the rule tomorrow morning with no one meaning to.
  expiresAt: z.coerce
    .date()
    .refine((date) => date.getTime() > Date.now(), {
      message: 'expiresAt must be in the future',
    })
    .nullable()
    .optional(),
});

export const bulkConventionStatusSchema = z.object({
  ids: z
    .array(entityId())
    .min(1, 'At least one convention ID required')
    .max(100),
  status: z.enum(['ACTIVE', 'ARCHIVED']),
});

// Bulk re-scope. Same scope+fk coherence rules as the
// single-row update path: PROJECT requires spaceId; WORKSPACE silently zeroes
// it at the service layer.
export const bulkConventionRescopeSchema = z
  .object({
    ids: z
      .array(entityId())
      .min(1, 'At least one convention ID required')
      .max(100),
    scopeLevel: scopeLevelSchema,
    spaceId: entityId().nullable().optional(),
    // The scope dialog writes through here.
    spaceIds: spaceIdsSchema.optional(),
  })
  .superRefine(refineSpaceTargets);

export const listConventionsQuerySchema = z.object({
  status: z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED']).optional(),
  category: z.enum(CATEGORIES).optional(),
  source: z.enum(['MANUAL', 'CORRECTION', 'IMPORTED', 'EXTRACTED']).optional(),
  spaceId: entityId().optional(),
  scopeLevel: scopeLevelSchema.optional(),
  // `/context/review?sourceId=` narrows review to one uploaded document.
  sourceId: entityId().optional(),
});
