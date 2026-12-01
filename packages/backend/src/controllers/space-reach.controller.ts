import { Response } from 'express';

import { AuthRequest } from '@/lib/types/auth';
import { logError } from '@/lib/utils/promise-safety';
import { asyncHandler } from '@/middleware/async-handler';
import {
  computeSpaceReach,
  RESCOPE_SENTENCE,
} from '@/services/space-reach.service';

/**
 * `GET /workspaces/:workspaceId/context/fleet/spaces`.
 * The arithmetic the scope dialog's sentence is made of.
 *
 * *"applies to Platform and Frontend - 12 of 46 repos"*: *"2 Spaces"* is our
 * noun, *"12 of 46 repos"* is theirs, and it is the number a set-valued scope
 * makes both possible and necessary.
 *
 * Counted through the LADDER, not `binding.spaceId`.
 * An unbound repo is not workspace-only: rung 2 serves it the
 * workspace's single Space, so it belongs in that Space's count. Reading the
 * column here would under-count exactly the repos the fleet table renders as
 * ` - unbound`, and the dialog would promise a smaller blast radius than the one
 * it causes.
 *
 * Rung 3 (`single-space`) is deliberately not corrected for, for the
 * same reason `getFleet` does not: it resolves from who is looking, and a count
 * quoted in a dialog about a shared rule must not change per viewer.
 *
 * Numbers here, sentence there. The rung sentences ship from the server
 * because they describe a mechanism; this one cannot, because the phrase depends
 * on a selection the user is still editing. So the server owns the arithmetic
 * and the *fixed* clause (`RESCOPE_SENTENCE`), and the client composes only the
 * noun phrase around them.
 */
export const getSpaceReach = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const { workspaceId } = req.params;

    try {
      const reach = await computeSpaceReach(workspaceId);
      res.json({
        success: true,
        data: {
          spaces: reach.spaces,
          /** The denominator. Every bound repo, whatever it resolves to. */
          totalRepos: reach.totalRepos,
          /**
           * Repos the ladder resolves to NO Space. A rule scoped to any Space
           * reaches none of these - only a workspace-wide one does - so the
           * dialog can say what widening does not fix.
           */
          unreachableRepos: reach.unreachableRepos,
          rescopeSentence: RESCOPE_SENTENCE,
        },
      });
    } catch (error) {
      logError(error, `SpaceReachController.getSpaceReach - ${workspaceId}`);
      throw error;
    }
  }
);
