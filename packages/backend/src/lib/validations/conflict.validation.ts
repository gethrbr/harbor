import { z } from 'zod';

import {
  MAX_LEARNING_BODY_CHARS,
  MIN_LEARNING_BODY_CHARS,
} from '@/lib/constants/learning-body';

import { entityId } from './common.validation';

// The owner conflict-resolution surface.

export const conflictIdParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
  conflictId: entityId('Invalid conflict ID'),
});

export const listConflictsQuerySchema = z.object({
  // Only the routed (needs-your-call) queue is user-facing this wave; held
  // KEEP_INCUMBENT conflicts stay off-queue. Accept the param for forward-compat.
  status: z.enum(['routed']).optional(),
});

export const resolveConflictSchema = z
  .object({
    action: z.enum(['KEEP_CHALLENGER', 'KEEP_INCUMBENT', 'KEEP_BOTH', 'MERGE']),
    /**
     * The rule the owner wrote in place of both - MERGE only.
     */
    mergedBody: z
      .string()
      .trim()
      .min(
        MIN_LEARNING_BODY_CHARS,
        `A merged rule must be at least ${MIN_LEARNING_BODY_CHARS} characters`
      )
      .max(
        MAX_LEARNING_BODY_CHARS,
        `A merged rule must be at most ${MAX_LEARNING_BODY_CHARS} characters`
      )
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.action === 'MERGE' && !value.mergedBody) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mergedBody'],
        message: 'A merged rule body is required to merge',
      });
    }
    // Rejected, not ignored. A body riding along on a keep-arm means the
    // client and the server disagree about which act is being requested, and the
    // acts differ by how many live rules get archived - silently dropping the
    // field would resolve that disagreement in favour of whichever one this
    // server happens to implement.
    if (value.action !== 'MERGE' && value.mergedBody !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mergedBody'],
        message: 'A merged rule body is only valid with action MERGE',
      });
    }
  });
