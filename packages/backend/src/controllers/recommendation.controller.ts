import {
  ContextScopeLevel,
  RecommendationStatus,
  RecommendationType,
} from '@prisma/client';
import { Response } from 'express';

import { conventionAtomKey } from '@/lib/kg/atom-keys';
import {
  countReportingSessionsForKeys,
  REPORTING_SESSIONS_FLOOR,
  type ReportingSessionFootprint,
} from '@/lib/kg/injection-footprint';
import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import { logError } from '@/lib/utils/promise-safety';
import { asyncHandler } from '@/middleware/async-handler';
import { AppError } from '@/middleware/error-handler';
import { rulesImportPath } from '@/services/capture-origin';
import { isContradictionDetectorEntitled } from '@/services/contradiction-gate';
import {
  approveProposal,
  dismissProposal,
  getReadableProposal,
  listProposals,
  proposalOrigins,
  routeProposalToOwner,
} from '@/services/proposal-review.service';
import { serviceRegistry } from '@/services/service-registry';

// A personal preference is only ever visible to its owner, so no one but its owner
// can list a PREFERENCE row. That promise is why a Tier-A preference
// is exempt from the workspace capture mode (`qualify-learning.decideAutoInsert`).
// A workspace that needs to govern personal captures can set `reviewPolicy: 'all'`
// to hold them for review; the contradiction net always applies.

/** One row's verdict inside a bulk approve. `ok` discriminates the union. */
type BulkApproveResult =
  | {
      ok: true;
      recommendationId: string;
      conventionId?: string;
      factId?: string;
    }
  | { ok: false; recommendationId: string; status: number; error: string };

/**
 * Turn a per-row rejection into something safe to hand back.
 *
 * Only an `AppError` message crosses the wire. Those are the deliberate,
 * reviewer-meaningful ones ("Recommendation not found or already resolved", a
 * 403 from the scope check). Anything else is a bug or an infrastructure fault
 * whose message is internal detail: a Prisma error would otherwise hand raw
 * text, naming the transaction API and its timeouts, to a browser. The full
 * error is still logged.
 */
function describeRowFailure(
  error: unknown,
  fallback: string
): { status: number; error: string } {
  if (error instanceof AppError) {
    return { status: error.statusCode, error: error.message };
  }
  return { status: 500, error: fallback };
}

export const listRecommendations = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { status, type } = req.query as {
        status?: RecommendationStatus;
        type?: RecommendationType;
      };

      // Goes through `listProposals`, not `RecommendationService.list`, so the
      // Space filter is computed in exactly one place.
      const recommendations = await listProposals(
        { workspaceId, userId: req.user!.id },
        { status, type }
      );

      res.json({ success: true, data: recommendations });
    } catch (error) {
      logError(
        error,
        `RecommendationController.listRecommendations - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const getRecommendation = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, recommendationId } = req.params;

      // Security - as this caller may see it, like the queue's list.
      const recommendation = await getReadableProposal(
        { workspaceId, userId: req.user!.id },
        recommendationId
      );
      // The same `importedFrom` the queue's list carries. A rule's Origin
      // timeline reads this endpoint, and without it an approved rule out of
      // a repo's CLAUDE.md said "<person who ran harbor init> submitted this".
      // And the same `evidence`: a rule a person stated went live without
      // ever sitting in the queue, so the drawer is where their words show.
      const origin = (await proposalOrigins(workspaceId, [recommendation])).get(
        recommendation.id
      );
      const importedFrom = rulesImportPath(origin?.sourceSessionId);

      res.json({
        success: true,
        data: origin?.evidence
          ? { ...recommendation, evidence: origin.evidence, importedFrom }
          : { ...recommendation, importedFrom },
      });
    } catch (error) {
      logError(
        error,
        `RecommendationController.getRecommendation - id: ${req.params.recommendationId}`
      );
      throw error;
    }
  }
);

export const approveRecommendation = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, recommendationId } = req.params;
      const userId = req.user!.id;
      const { body, name, description, content, scopeLevel, spaceId } =
        req.body;

      // Scope resolution and the manage check live in `proposal-review.service`
      // with the write; the agent's `approve_proposal` runs the same ones.
      //
      // The origin guard is `null` on purpose: this surface is the second gate.
      // A person who approves a learning they captured in chat is the two-gate
      // review working as designed. The guard stops the agent from being both
      // gates inside one conversation.
      const result = await approveProposal(
        { workspaceId, userId },
        recommendationId,
        { body, name, description, content, scopeLevel, spaceId },
        null,
        // No quote either: the dialog renders the proposal the person is
        // approving, so there is nothing a text check could add. The agent
        // quotes it because an id is all IT has.
        null
      );

      res.json({ success: true, data: result });
    } catch (error) {
      logError(
        error,
        `RecommendationController.approveRecommendation - id: ${req.params.recommendationId}`
      );
      throw error;
    }
  }
);

/**
 * One request, N approvals, N verdicts.
 *
 * Rows are approved one at a time. Each approval takes the
 * `Workspace.contextVersion` row lock (`applyApprovedConventionTx`) inside an
 * interactive transaction, so approving in parallel would exhaust the
 * connection pool and the transaction timeout on large selections. Do not turn
 * this into a `Promise.all`.
 *
 * Each row gets its own verdict, and the response is a 200 even when some rows
 * fail, so the caller can say "approved 4, 2 failed". The loop never aborts on
 * a failure. The permission check stays per row: `approveProposal` runs
 * `assertMayTriage` against each row's own target scope, so a row the caller
 * may not publish fails alone.
 */
export const bulkApproveRecommendations = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    const userId = req.user!.id;
    const { items } = req.body as {
      items: Array<
        { recommendationId: string } & {
          body?: string;
          name?: string;
          description?: string;
          content?: string;
          scopeLevel?: ContextScopeLevel;
          spaceId?: string;
        }
      >;
    };

    const results: BulkApproveResult[] = [];

    for (const { recommendationId, ...edits } of items) {
      try {
        // Same call the single-row route makes, including the `null` origin
        // guard - a reviewer on /context/review IS the second gate (see
        // `approveRecommendation` above). Approving in bulk must not quietly
        // relax a check the one-at-a-time door applies.
        const result = await approveProposal(
          { workspaceId, userId },
          recommendationId,
          edits,
          null,
          null
        );
        results.push({ ...result, recommendationId, ok: true });
      } catch (error) {
        // Never swallowed: the row's verdict goes back to the caller and the
        // failure is logged with its id, so a partial batch is diagnosable from
        // the logs alone.
        logError(
          error,
          `RecommendationController.bulkApproveRecommendations - id: ${recommendationId}`
        );
        results.push({
          recommendationId,
          ok: false,
          ...describeRowFailure(error, 'Approval failed'),
        });
      }
    }

    const approved = results.filter((r) => r.ok).length;
    res.json({
      success: true,
      data: { approved, failed: results.length - approved, results },
    });
  }
);

/** One row's verdict inside a bulk dismiss. `ok` discriminates the union. */
type BulkDismissResult =
  | { ok: true; recommendationId: string }
  | { ok: false; recommendationId: string; status: number; error: string };

/**
 * One request, N dismissals, N verdicts. Mirrors `bulkApproveRecommendations`.
 *
 * Sequential, for the same reason. `RecommendationService.dismiss` bumps
 * `Workspace.contextVersion` inside its own interactive transaction, so
 * concurrent dismisses would contend for one row lock while each holds a pool
 * connection. Do not turn this loop into a `Promise.all`.
 *
 * Each row gets its own verdict and a partial success is a 200, so the caller
 * can render "Dismissed 38, 2 failed". Permission stays per row:
 * `dismissProposal` runs `assertMayTriage` against the row's own scope.
 */
export const bulkDismissRecommendations = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;
    const userId = req.user!.id;
    const { recommendationIds } = req.body as { recommendationIds: string[] };

    const results: BulkDismissResult[] = [];

    for (const recommendationId of recommendationIds) {
      try {
        // Same call the single-row route makes, including the two `null`s -
        // see `dismissRecommendation` below for why the review surface passes
        // no origin guard and no quote. Dismissing in bulk must not quietly
        // relax a check the one-at-a-time door applies.
        await dismissProposal(
          { workspaceId, userId },
          recommendationId,
          null,
          null
        );
        results.push({ recommendationId, ok: true });
      } catch (error) {
        // Never swallowed: the row's verdict goes back to the caller AND the
        // failure is logged with its id, so a partial batch is diagnosable from
        // the logs alone.
        logError(
          error,
          `RecommendationController.bulkDismissRecommendations - id: ${recommendationId}`
        );
        results.push({
          recommendationId,
          ok: false,
          ...describeRowFailure(error, 'Dismiss failed'),
        });
      }
    }

    const dismissed = results.filter((r) => r.ok).length;
    res.json({
      success: true,
      data: { dismissed, failed: results.length - dismissed, results },
    });
  }
);

export const dismissRecommendation = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, recommendationId } = req.params;
      const userId = req.user!.id;

      // `null` - see `approveRecommendation` above for why the review surface
      // is the one caller that passes no origin guard.
      await dismissProposal(
        { workspaceId, userId },
        recommendationId,
        null,
        null
      );

      res.json({ success: true });
    } catch (error) {
      logError(
        error,
        `RecommendationController.dismissRecommendation - id: ${req.params.recommendationId}`
      );
      throw error;
    }
  }
);

export const getRecommendationCount = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;

      const count = await serviceRegistry
        .getRecommendationService()
        .getPendingCount(workspaceId);

      res.json({ success: true, data: { count } });
    } catch (error) {
      logError(
        error,
        `RecommendationController.getRecommendationCount - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

// Contradiction warning at approve time. Returns ranked conflict candidates for
// the proposed body and target scope, so someone with manage rights can preview before approving.
// Read-only: no rate limit, no idempotency. The client calls it when the dialog
// opens and when the body or scope changes.
//
// Convention proposals only.
export const getRecommendationContradictions = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, recommendationId } = req.params;
      const userId = req.user!.id;

      // Security - the publish check below asks about a scope the QUERY may name,
      // so on its own it let a caller run another Space's proposal against
      // their own rules. The proposal must be one they can read first.
      const recommendation = await getReadableProposal(
        { workspaceId, userId },
        recommendationId
      );

      const isConventionLike =
        recommendation.type === RecommendationType.CONVENTION ||
        recommendation.type === RecommendationType.PATTERN ||
        recommendation.type === RecommendationType.GOTCHA;

      if (!isConventionLike) {
        res.json({
          success: true,
          data: { candidates: [], usedLlm: false, supported: false },
        });
        return;
      }

      // Accept an optional ?body= (the reviewer may have edited the body in the
      // dialog) + scope override. Defaults mirror the controller approve
      // path: query → recommendation → workspace fallback.
      const queryBody =
        typeof req.query.body === 'string' ? req.query.body : undefined;
      const queryScopeLevel =
        typeof req.query.scopeLevel === 'string'
          ? (req.query.scopeLevel as ContextScopeLevel)
          : undefined;
      const querySpaceId =
        typeof req.query.spaceId === 'string' ? req.query.spaceId : undefined;

      const targetScopeLevel: ContextScopeLevel =
        queryScopeLevel ??
        recommendation.scopeLevel ??
        ContextScopeLevel.WORKSPACE;
      const targetSpaceId = querySpaceId ?? recommendation.spaceId ?? null;

      const proposedBody = (queryBody ?? recommendation.body ?? '').trim();

      const result = await serviceRegistry
        .getContradictionService()
        .findContradictions({
          workspaceId,
          body: proposedBody,
          // The category filter is dropped for this preview: most rules sit
          // in `OTHER`, and a reversal is not obliged to land in the same
          // bucket as the rule it reverses. The scope cascade is the real
          // visibility boundary and it still applies.
          category: null,
          target: {
            scopeLevel: targetScopeLevel,
            spaceId: targetSpaceId,
          },
          // Gated exactly like the admission gate: the classifier runs only
          // where the edition turns it on for the workspace, and a failed
          // lookup degrades to the lexical preview rather than failing the dialog.
          classifySemantic: await isContradictionDetectorEntitled(workspaceId),
          requestedBy: userId,
        });

      // The consequence half: how many reporting sessions inject each rule.
      //
      // Only for candidates that interrupt the reviewer (WARN and BLOCK, never
      // POTENTIAL), so no query is spent on rows nobody is shown. One batched
      // query covers all of them.
      //
      // Best-effort: a failed count must not fail the check it decorates. Every
      // candidate then reads `unmeasured`, which the screen renders as a dash
      // rather than as a zero.
      const interrupting = result.candidates.filter(
        (c) => c.severity === 'WARN' || c.severity === 'BLOCK'
      );
      const interruptingIds = interrupting.map((c) => c.id);

      const [footprints, stewardship] = await Promise.all([
        countReportingSessionsForKeys(
          prisma,
          workspaceId,
          // The bridged key for the count, and the raw `c.id` for both the
          // stewardship read below and the route-to-owner write. Same candidate,
          // two ids; see the header on `injection-footprint.ts`.
          interruptingIds.map(conventionAtomKey),
          REPORTING_SESSIONS_FLOOR
        ).catch(() => new Map<string, ReportingSessionFootprint>()),
        // Say only what the system knows. `Convention` has no certification
        // field, so the screen cannot say "certified by". What it has is
        // `ownerId !== null && !autoProvisional`, which `conflict-adjudicator.ts`
        // calls owner-locked and which makes the ladder route rather than
        // auto-supersede. These are the two columns behind "owned by, not
        // provisional".
        interruptingIds.length
          ? prisma.convention.findMany({
              where: { id: { in: interruptingIds }, workspaceId },
              select: {
                id: true,
                ownerId: true,
                autoProvisional: true,
                createdAt: true,
              },
            })
          : Promise.resolve([]),
      ]);
      const stewardById = new Map(stewardship.map((c) => [c.id, c]));

      res.json({
        success: true,
        data: {
          candidates: result.candidates.map((c) => {
            const steward = stewardById.get(c.id);
            return {
              ...c,
              reportingSessions:
                footprints.get(conventionAtomKey(c.id)) ?? null,
              ownerId: steward?.ownerId ?? null,
              // The predicate the ladder itself uses (`isOwnerLocked`), computed
              // here rather than left to the client to re-derive from two
              // columns: a second definition of "owner-locked" is how a screen
              // ends up disagreeing with the decision it is explaining.
              ownerLocked: steward
                ? steward.ownerId !== null && !steward.autoProvisional
                : false,
              createdAt: steward?.createdAt ?? null,
            };
          }),
          usedLlm: result.usedLlm,
          supported: true,
        },
      });
    } catch (error) {
      logError(
        error,
        `RecommendationController.getRecommendationContradictions - id: ${req.params.recommendationId}`
      );
      throw error;
    }
  }
);

/**
 * Route this proposal to the owner of the rule it contradicts.
 *
 * The third choice on the contradiction decision surface, beside approve and
 * supersede, and not now.
 *
 * `refuseOriginSession` is `null` here for the same reason approve passes it:
 * this is the review surface, and the human who opened the queue is the second
 * gate. `quoted` is `null` because the reviewer has the row on screen.
 *
 * A no-op is a 200, not a 500. `recordAutoContradiction` returns `null` when
 * the challenger raced away, the incumbent is not ACTIVE, or the pair is
 * already open (the commonest case, since the capture-time detector may have
 * filed it). The client renders "already routed" off `routed: false`.
 */
export const routeRecommendationToOwner = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, recommendationId } = req.params;
      const { incumbentId } = req.body as { incumbentId: string };

      const result = await routeProposalToOwner(
        { workspaceId, userId: req.user!.id },
        recommendationId,
        incumbentId,
        null,
        null
      );

      res.json({ success: true, data: result });
    } catch (error) {
      logError(
        error,
        `RecommendationController.routeRecommendationToOwner - id: ${req.params.recommendationId}`
      );
      throw error;
    }
  }
);
