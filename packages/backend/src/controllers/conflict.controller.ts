import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { AuthRequest } from '@/lib/types/auth';
import { logError } from '@/lib/utils/promise-safety';
import { asyncHandler } from '@/middleware/async-handler';
import { AppError } from '@/middleware/error-handler';
import type { ResolveConflictAction } from '@/services/recommendation.service';
import { serviceRegistry } from '@/services/service-registry';

// The owner conflict-resolution surface. Reads the
// routed queue and resolves a conflict (keep-new / keep-current / keep-both).

export const listConflicts = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;

      // Security - every routed conflict in the workspace, both bodies and the
      // person's words, went to anyone in the workspace. Filtered like the review queue.
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);
      const conflicts = await serviceRegistry
        .getRecommendationService()
        .listRoutedConflicts(workspaceId, { readableSpaceIds });

      res.json({ success: true, data: conflicts });
    } catch (error) {
      logError(
        error,
        `ConflictController.listConflicts - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

// Measure-only rubber-stamp telemetry for the Health
// surface: per-class accept-vs-override on owner-resolved conflicts. Access-only
// (a read, no scope-local action), so no manage gate.
export const getConflictTelemetry = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;

      const telemetry = await serviceRegistry
        .getRecommendationService()
        .getConflictTelemetry(workspaceId);

      res.json({ success: true, data: telemetry });
    } catch (error) {
      logError(
        error,
        `ConflictController.getConflictTelemetry - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const resolveConflict = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, conflictId } = req.params;
      const userId = req.user!.id;
      const { action, mergedBody } = req.body as {
        action: ResolveConflictAction;
        mergedBody?: string;
      };

      // Load the conflict first so the per-scope manage gate runs on the trusted
      // server side (mirrors approve/dismiss): workspace access is checked by
      // middleware, but touching a scope-local rule needs manage rights on it.
      const conflict = await serviceRegistry
        .getRecommendationService()
        .getConflictById(conflictId, workspaceId);
      if (!conflict) {
        throw new AppError('Conflict not found', 404);
      }

      const result = await serviceRegistry
        .getRecommendationService()
        .resolveRoutedConflict({
          conflictId,
          workspaceId,
          resolvedById: userId,
          action,
          mergedBody,
        });

      res.json({ success: true, data: result });
    } catch (error) {
      logError(
        error,
        `ConflictController.resolveConflict - id: ${req.params.conflictId}`
      );
      throw error;
    }
  }
);

/**
 * The merge draft - two contradicting rules → one, for the owner to edit before
 * they replace both.
 *
 * Gated exactly like `resolveConflict` and not like the two reads above: it
 * spends tokens and it is the first step of an act that retires live rules, so
 * a person who could not perform the merge must not be able to start it.
 */
export const draftConflictMerge = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, conflictId } = req.params;

      const conflict = await serviceRegistry
        .getRecommendationService()
        .getConflictById(conflictId, workspaceId);
      if (!conflict) {
        throw new AppError('Conflict not found', 404);
      }

      const draft = await serviceRegistry
        .getRecommendationService()
        .draftConflictMerge({ conflictId, workspaceId });

      res.json({ success: true, data: draft });
    } catch (error) {
      logError(
        error,
        `ConflictController.draftConflictMerge - id: ${req.params.conflictId}`
      );
      throw error;
    }
  }
);
