import { ContextScopeLevel } from '@prisma/client';
import { z } from 'zod';

import { entityId } from './common.validation';

// DERIVED from Prisma, never hand-copied. A hand-written list drifts from the
// schema's `ContextScopeLevel`, and a value the schema dropped then passes
// validation and throws at the query engine: a 500 where a rejected write owes
// a 400.
// `z.nativeEnum` makes the validator move with the schema by construction.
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

export const alwaysOnWorkspaceParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

export const alwaysOnRuleIdParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
  ruleId: entityId('Invalid rule ID'),
});

// Every always-on rule is a workspace rule, so the manage check is unconditional in
// the controller. The schema is deliberately not `.strict()`: a client that
// still sends `visibility` has it ignored rather than rejected.
export const createAlwaysOnRuleSchema = z
  .object({
    body: z
      .string()
      .min(5, 'Rule must be at least 5 characters')
      .max(300, 'Rule must be at most 300 characters'),
    scopeLevel: scopeLevelSchema.optional(),
    spaceId: entityId().optional(),
    category: z.enum(CATEGORIES).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.scopeLevel === 'PROJECT' && !data.spaceId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'spaceId is required for a PROJECT-scoped rule',
        path: ['spaceId'],
      });
    }
  });
