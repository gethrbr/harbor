import { Response } from 'express';
import { z } from 'zod';

import { holdReasonList } from '@/lib/kg/capture-policy';
import { AuthRequest } from '@/lib/types/auth';
import { type unusedRetirePreviewQuerySchema } from '@/lib/validations/workspace-agent-settings.validation';
import { asyncHandler } from '@/middleware/async-handler';
import {
  sweepCap,
  UnusedRuleRetirementService,
} from '@/services/unused-rule-retirement.service';
import { WorkspaceAgentGovernanceService } from '@/services/workspace-agent-governance.service';

const service = new WorkspaceAgentGovernanceService();
const retirementService = new UnusedRuleRetirementService();

/** How many eligible rules the preview ships. The COUNT is always exact; this
 *  caps the list behind "See them", which is a thing a person reads. */
const PREVIEW_ROW_LIMIT = 200;

/**
 * GET /api/workspaces/:workspaceId/agent-settings: the workspace's capture and
 * retirement settings, with the list of reasons a capture waits for review
 * (from the list the capture paths store, so the settings page cannot drift
 * from them).
 */
export const getAgentSettings = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    const settings = await service.readSettings(workspaceId);
    res.json({
      success: true,
      data: { ...settings, holdReasons: holdReasonList() },
    });
  }
);

/** PUT /api/workspaces/:workspaceId/agent-settings */
export const updateAgentSettings = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    // The actor is passed, never taken from the body: the retirement policy's
    // receipt names whoever turned it on, and a client must not be able to
    // name a different actor.
    const settings = await service.updateSettings(
      workspaceId,
      req.body,
      req.user!.id
    );
    res.json({ success: true, data: settings });
  }
);

/**
 * GET /api/workspaces/:workspaceId/agent-settings/unused-retire-preview?days=90
 * whoever may manage the workspace only.
 *
 * The dry run the person sees before turning the policy on, and the same call
 * the setting's preview line reads on every change of the Select. It reads the
 * unsaved form, so `days` and `exempt` are query parameters rather than the
 * stored setting.
 *
 * `measured: false` is a normal answer, not an error: a workspace whose
 * ledger is younger than the window gets `availableFrom` and an empty list.
 */
export const getUnusedRetirePreview = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    // Typed from the schema. The cast is sound because `validateSchema(
    // unusedRetirePreviewQuerySchema, 'query')` runs first and writes back its
    // parsed output, so `days` is a coerced 60 | 90 | 180 by here. Using the
    // schema's own type means removing that middleware breaks the build rather
    // than handing `planForWorkspace` the string "90".
    const { days, exempt } = req.query as unknown as z.infer<
      typeof unusedRetirePreviewQuerySchema
    >;

    // Spread rather than `exemptKinds: exempt`, so an absent parameter does
    // not become an explicit `undefined` that reads as an override of nothing.
    // The service distinguishes "no override, use the stored list" from "this
    // person ticked nothing", and those are opposite policies.
    const plan = await retirementService.planForWorkspace(
      workspaceId,
      days,
      exempt === undefined ? {} : { exemptKinds: exempt }
    );

    res.json({
      success: true,
      data: {
        days: plan.days,
        measured: plan.measured,
        trackingSince: plan.trackingSince,
        coveredThrough: plan.coveredThrough,
        availableFrom: plan.availableFrom,
        activeRules: plan.activeRules,
        eligibleCount: plan.eligible.length,
        // The per-run bound, sent alongside the backlog rather than left for
        // the person to discover. `eligibleCount` is what the policy will
        // eventually retire; this is the most any one Sunday takes.
        perRunCap: sweepCap(plan.activeRules),
        exemptCount: Object.values(plan.exemptByReason).reduce(
          (a, b) => a + b,
          0
        ),
        exemptByReason: plan.exemptByReason,
        rules: plan.eligible.slice(0, PREVIEW_ROW_LIMIT),
        rulesTruncated: plan.eligible.length > PREVIEW_ROW_LIMIT,
      },
    });
  }
);
