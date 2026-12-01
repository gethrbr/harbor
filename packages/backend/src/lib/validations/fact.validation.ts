import { ContextScopeLevel } from '@prisma/client';
import { z } from 'zod';

import { entityId } from './common.validation';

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

const MEMORY_TYPES = ['FEEDBACK', 'PROJECT', 'REFERENCE'] as const;

export const factParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

export const factIdParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
  memoryId: entityId('Invalid memory ID'),
});

export const createFactSchema = z
  .object({
    name: z
      .string()
      .min(3, 'Name must be at least 3 characters')
      .max(100, 'Name must be at most 100 characters'),
    description: z
      .string()
      .min(5, 'Description must be at least 5 characters')
      .max(300, 'Description must be at most 300 characters'),
    content: z
      .string()
      .min(10, 'Content must be at least 10 characters')
      .max(10000, 'Content must be at most 10000 characters'),
    type: z.enum(MEMORY_TYPES),
    category: z.enum(CATEGORIES),
    spaceId: entityId().optional(),
    scopeLevel: scopeLevelSchema.optional(),
    status: z.enum(['ACTIVE', 'DRAFT']).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.scopeLevel === 'PROJECT' && !data.spaceId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'spaceId is required for PROJECT scope',
        path: ['spaceId'],
      });
    }
  });

export const updateFactSchema = z.object({
  name: z.string().min(3).max(100).optional(),
  description: z.string().min(5).max(300).optional(),
  content: z.string().min(10).max(10000).optional(),
  type: z.enum(MEMORY_TYPES).optional(),
  category: z.enum(CATEGORIES).optional(),
  status: z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED']).optional(),
  spaceId: entityId().nullable().optional(),
  scopeLevel: scopeLevelSchema.optional(),
  // See convention.validation for the contract.
  ownerId: entityId().nullable().optional(),
  lastReviewedAt: z.coerce.date().nullable().optional(),
});

export const bulkFactStatusSchema = z.object({
  ids: z.array(entityId()).min(1, 'At least one memory ID required').max(100),
  status: z.enum(['ACTIVE', 'ARCHIVED']),
});

// Bulk re-scope. Mirror of bulkConventionRescopeSchema; see
// convention.validation for the contract notes.
export const bulkFactRescopeSchema = z
  .object({
    ids: z.array(entityId()).min(1, 'At least one memory ID required').max(100),
    scopeLevel: scopeLevelSchema,
    spaceId: entityId().nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.scopeLevel === 'PROJECT' && !data.spaceId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'spaceId is required for PROJECT scope',
        path: ['spaceId'],
      });
    }
  });

export const listFactsQuerySchema = z.object({
  status: z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED']).optional(),
  type: z.enum(MEMORY_TYPES).optional(),
  category: z.enum(CATEGORIES).optional(),
  source: z.enum(['MANUAL', 'CORRECTION', 'IMPORTED', 'EXTRACTED']).optional(),
  spaceId: entityId().optional(),
  scopeLevel: scopeLevelSchema.optional(),
});
