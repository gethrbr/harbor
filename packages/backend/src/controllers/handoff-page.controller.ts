/**
 * Harbor Handoffs: the `/handoffs` page's two doors. List the
 * handoffs you wrote or the ones handed to you, and withdraw one nobody has picked up.
 *
 * Yours and yours only, people with manage rights included. The service keys every read on the caller as
 * author or addressee, so there is no view for anyone else of anyone's handoffs. Real text, no masking:
 * the reader is the person themself, in their own browser.
 */
import { Response } from 'express';

import { AuthRequest } from '@/lib/types/auth';
import { asyncHandler } from '@/middleware/async-handler';
import {
  cancelHandoff,
  displayNameOf,
  HandoffError,
  handoffsForPage,
  type HandoffBox,
  type HandoffGitState,
  type HandoffWithPeople,
} from '@/services/handoff.service';

/** One row of the page, with the drawer's detail. */
export interface HandoffPageRow {
  readonly id: string;
  readonly goal: string;
  readonly note: string;
  readonly repo: string;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly vendor: string | null;
  /** The agent session that wrote it, so the Threads page can show it in that chat. */
  readonly sessionId: string | null;
  readonly createdAt: string;
  readonly offerUntil: string;
  readonly pickedAt: string | null;
  readonly pickedVendor: string | null;
  readonly cancelledAt: string | null;
  readonly gitState: HandoffGitState | null;
  /** `null` for a handoff to yourself. */
  readonly from: { readonly id: string; readonly name: string };
  readonly to: { readonly id: string; readonly name: string } | null;
  /** Who picked it up, when it was not the author themself. */
  readonly pickedByMe: boolean;
}

function gitStateOf(value: unknown): HandoffGitState | null {
  if (value === null || typeof value !== 'object') return null;
  const { dirty, unpushed } = value as { dirty?: unknown; unpushed?: unknown };
  if (!Array.isArray(dirty)) return null;
  return {
    dirty: dirty.filter((path): path is string => typeof path === 'string'),
    unpushed: typeof unpushed === 'number' ? unpushed : null,
  };
}

function rowOf(row: HandoffWithPeople, callerId: string): HandoffPageRow {
  return {
    id: row.id,
    goal: row.goal,
    note: row.note,
    repo: row.repo,
    branch: row.branch,
    headSha: row.headSha,
    vendor: row.vendor,
    sessionId: row.sessionId,
    createdAt: row.createdAt.toISOString(),
    offerUntil: row.offerUntil.toISOString(),
    pickedAt: row.pickedAt?.toISOString() ?? null,
    pickedVendor: row.pickedVendor,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    gitState: gitStateOf(row.gitState),
    from: { id: row.user.id, name: displayNameOf(row.user) },
    to:
      row.toUser === null
        ? null
        : { id: row.toUser.id, name: displayNameOf(row.toUser) },
    pickedByMe: row.pickedByUserId === callerId,
  };
}

function boxOf(value: unknown): HandoffBox | null {
  if (value === undefined || value === 'mine') return 'mine';
  return value === 'to-me' ? 'to-me' : null;
}

/** `GET /workspaces/:workspaceId/handoffs?box=mine|to-me` */
export const listHandoffs = asyncHandler(
  async (req: AuthRequest, res: Response): Promise<void> => {
    const box = boxOf(req.query.box);
    if (box === null) {
      res
        .status(400)
        .json({ success: false, error: 'box must be "mine" or "to-me"' });
      return;
    }
    const callerId = req.user!.id;
    const rows = await handoffsForPage({
      workspaceId: req.params.workspaceId,
      userId: callerId,
      box,
    });
    res.status(200).json({
      success: true,
      data: rows.map((row) => rowOf(row, callerId)),
    });
  }
);

/** `POST /workspaces/:workspaceId/handoffs/:id/cancel` */
export const cancelHandoffRoute = asyncHandler(
  async (req: AuthRequest, res: Response): Promise<void> => {
    const callerId = req.user!.id;
    try {
      const row = await cancelHandoff({
        workspaceId: req.params.workspaceId,
        userId: callerId,
        id: req.params.id,
      });
      res.status(200).json({ success: true, data: rowOf(row, callerId) });
    } catch (error) {
      if (error instanceof HandoffError) {
        res.status(error.status).json({ success: false, error: error.message });
        return;
      }
      throw error;
    }
  }
);
