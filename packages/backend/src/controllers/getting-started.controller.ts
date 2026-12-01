/**
 * Getting Started - the first-run checklist's one read.
 *
 * There is one writer here, and it records an answer, not a tick: a step is
 * marked done by the state that proves it, never by a button. "General is
 * enough for now" is the person's answer to the Spaces step, and "they
 * answered" is the state that step reads.
 * Dismissal is a per-user preference and rides the existing
 * `PATCH /users/me/preferences`.
 */

import { Response } from 'express';

import { AuthRequest } from '@/lib/types/auth';
import { logError } from '@/lib/utils/promise-safety';
import { asyncHandler } from '@/middleware/async-handler';
import { serviceRegistry } from '@/services/service-registry';

export const getGettingStarted = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    try {
      // The caller, never a parameter: "Install Harbor in your repo" asks
      // whether THIS person's machine reported in, the same key the machine
      // report is written under (`machine-report.controller.ts`).
      const data = await serviceRegistry
        .getGettingStartedService()
        .getSteps(workspaceId, req.user!.id);
      res.json({ success: true, data });
    } catch (error) {
      logError(
        error,
        `GettingStartedController.getGettingStarted - ${workspaceId}`
      );
      throw error;
    }
  }
);

/** `POST .../context/getting-started/spaces-acknowledged`: "General is enough for now". */
export const acknowledgeSpaces = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    try {
      const data = await serviceRegistry
        .getGettingStartedService()
        .acknowledgeSpaces(workspaceId, req.user!.id);
      res.json({ success: true, data });
    } catch (error) {
      logError(
        error,
        `GettingStartedController.acknowledgeSpaces - ${workspaceId}`
      );
      throw error;
    }
  }
);
