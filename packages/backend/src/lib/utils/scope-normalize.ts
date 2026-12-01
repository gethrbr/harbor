import { ContextScopeLevel } from '@prisma/client';

import { AppError } from '@/middleware/error-handler';

// Shared scope+fk coherence resolver used by bulk-rescope on
// Convention / Skill / Fact controllers. Mirrors the precedence +
// coherence rules baked into recommendation.service `resolveApprovalScope`
// without entangling that file's tx-scoped resolution chain:
//   WORKSPACE → spaceId forced to null
//   PROJECT   → spaceId required
//
// The Zod superRefine on each bulk-rescope schema already rejects
// PROJECT-without-spaceId at the route boundary; the throw below is
// defense-in-depth (catch a future refactor that bypasses the schema, e.g. a
// service-internal caller).
interface NormalizedRescope {
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
}

interface RescopeInput {
  scopeLevel: ContextScopeLevel;
  spaceId?: string | null;
}

export function normalizeBulkRescope(input: RescopeInput): NormalizedRescope {
  if (input.scopeLevel === ContextScopeLevel.WORKSPACE) {
    return {
      scopeLevel: ContextScopeLevel.WORKSPACE,
      spaceId: null,
    };
  }
  if (!input.spaceId) {
    throw new AppError('spaceId is required when scopeLevel is PROJECT', 400);
  }
  return {
    scopeLevel: ContextScopeLevel.PROJECT,
    spaceId: input.spaceId,
  };
}
