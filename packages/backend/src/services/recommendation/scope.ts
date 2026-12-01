// Body hashes, and the scope an approved rule lands in.

import { createHash } from 'crypto';

import { ContextScopeLevel } from '@prisma/client';

import { normalize } from '@/lib/utils/string-similarity';
import { AppError } from '@/middleware/error-handler';

export function computeBodyHash(body: string): string {
  return createHash('sha256').update(normalize(body)).digest('hex');
}

// Every approval persists an explicit scopeLevel, so a row never inherits the
// DB default by omission. resolveApprovalScope turns the precedence chain into
// one {scopeLevel, spaceId} pair with fk coherence: WORKSPACE forces spaceId
// to null, PROJECT requires it (else AppError 400, a malformed payload).
export interface ResolvedScope {
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
  /**
   * The multi-target list for the models that carry one (`Convention`). An
   * approval resolves exactly ONE target, because a recommendation names one,
   * so this is `[]` or `[spaceId]`. Every writer sets BOTH columns from here,
   * so `spaceId` and `spaceIds` never disagree.
   */
  spaceIds: string[];
}

interface ScopeCandidate {
  scopeLevel?: ContextScopeLevel | null;
  spaceId?: string | null;
}

export function resolveApprovalScope(
  ...sources: ScopeCandidate[]
): ResolvedScope {
  let scopeLevel: ContextScopeLevel | undefined;
  let spaceId: string | undefined;
  for (const src of sources) {
    if (!src) continue;
    if (scopeLevel === undefined && src.scopeLevel) {
      scopeLevel = src.scopeLevel;
    }
    if (spaceId === undefined && src.spaceId) {
      spaceId = src.spaceId;
    }
  }

  // Explicit default at the application layer - not the DB default - so
  // the outbox payload, audit trail, and FE response all reflect intent.
  const finalLevel: ContextScopeLevel =
    scopeLevel ?? ContextScopeLevel.WORKSPACE;

  if (finalLevel === ContextScopeLevel.WORKSPACE) {
    // Forced fk zero-out: a workspace-scoped row with a leftover
    // spaceId would be an illegal scope+fk combination.
    return { scopeLevel: finalLevel, spaceId: null, spaceIds: [] };
  }

  // PROJECT
  if (!spaceId) {
    throw new AppError('spaceId is required when scopeLevel is PROJECT', 400);
  }
  return { scopeLevel: finalLevel, spaceId, spaceIds: [spaceId] };
}

export function assertScopeCoherence(
  row: {
    scopeLevel: ContextScopeLevel | null;
    spaceId: string | null;
  },
  context: { entity: string; id: string }
): void {
  // Post-tx assertion - last line of defense against a future code path
  // or migration that lets a row land with scopeLevel=null or with an
  // illegal scope+fk combination. Throwing here lets the controller
  // return 5xx and the approval is replayable (the outbox is durable).
  if (!row.scopeLevel) {
    throw new AppError(
      `${context.entity} ${context.id} persisted with null scopeLevel after approval`,
      500
    );
  }
  if (row.scopeLevel === ContextScopeLevel.WORKSPACE) {
    if (row.spaceId) {
      throw new AppError(
        `${context.entity} ${context.id} persisted with WORKSPACE scope but non-null space fk`,
        500
      );
    }
  } else if (row.scopeLevel === ContextScopeLevel.PROJECT && !row.spaceId) {
    throw new AppError(
      `${context.entity} ${context.id} persisted with PROJECT scope but null spaceId`,
      500
    );
  }
}
