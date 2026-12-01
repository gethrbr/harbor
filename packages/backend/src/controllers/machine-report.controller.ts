/**
 * `POST /workspaces/:workspaceId/context/sync-report` - **a machine says what it
 * is holding.**
 *
 * Keyed by the authenticated user, never by a parameter, exactly as
 * `/context/env-bundle` is and for the same reason: the receipt has to prove a
 * destination addressed to a PERSON, and a `?userId=` would let one person file
 * a report against another's laptop. The machine key comes from the body because
 * only the machine knows it; who it belongs to comes from the token.
 *
 * The machine key authorises nothing. It is a string anybody can put in
 * a file. It disambiguates one person's laptops from each other and does no
 * other work - a server that trusted it would be trusting the client's own
 * assertion about identity.
 *
 * No permission check beyond workspace access, and that is deliberate.
 * Reporting is not a privileged action: the payload describes files the server
 * itself decided to send this person, and refusing the report of a person who
 * may not *manage* distribution would leave their machine permanently
 * unaccounted for on the map while the files sit on their disk.
 */
import { Response } from 'express';

import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import type { SyncReportBody } from '@/lib/validations/machine-report.validation';
import { asyncHandler } from '@/middleware/async-handler';
import { editionPeople } from '@/services/edition-people';
import {
  recordMachineReport,
  type ReportedFile,
  type ReportedSkill,
} from '@/services/machine-report.service';

/**
 * The CLI speaks the vocabulary its own scan uses; the column is an enum.
 *
 * Translated here rather than shouted at either side. `harborloop`'s
 * `ScannedState` has been `ours | forked | missing | unverifiable` since the
 * manifest grew digests, and `documents/inspect.ts` and `skills.ts` both render
 * those words to a human in `harbor doctor`. Renaming them for the wire would
 * make the CLI's output and its payload two vocabularies for one fact.
 */
const STATE: Record<
  SyncReportBody['files'][number]['state'],
  ReportedFile['state']
> = {
  ours: 'OURS',
  forked: 'FORKED',
  missing: 'MISSING',
  unverifiable: 'UNVERIFIABLE',
};

/**
 * The same translation, one lane over - `Owner` in `context-budget.ts` is what
 * `harbor context` prints to a human, and the column is an enum.
 */
const OWNER: Record<
  NonNullable<SyncReportBody['budget']>['skills'][number]['owner'],
  ReportedSkill['owner']
> = {
  harbor: 'HARBOR',
  'other-tool': 'OTHER_TOOL',
  nobody: 'NOBODY',
};

export const postSyncReport = asyncHandler(
  async (req: AuthRequest, res: Response): Promise<void> => {
    const { workspaceId } = req.params;
    const userId = req.user!.id;
    const body = req.body as SyncReportBody;

    const recorded = await recordMachineReport(prisma, workspaceId!, userId, {
      machineKey: body.machineId,
      hostname: body.hostname,
      os: body.os,
      osVersion: body.osVersion ?? null,
      cliVersion: body.cliVersion ?? null,
      bundleHash: body.bundleHash ?? null,
      files: body.files.map((file) => ({
        kind: file.kind,
        agent: file.agent,
        dir: file.dir,
        file: file.file,
        sha256: file.sha256,
        state: STATE[file.state],
      })),
      /**
       * Spread, so an absent block stays absent. `budget: undefined`
       * would be the same value here, but writing it as a conditional spread
       * makes the rule visible at the one place a future field could quietly
       * default it to an empty object.
       */
      ...(body.budget === undefined
        ? {}
        : {
            budget: {
              tokens: body.budget.tokens,
              unmeasuredLines: body.budget.unmeasuredLines,
              skillsIndexed: body.budget.skillsIndexed,
              skillsManaged: body.budget.skillsManaged,
              skillsOtherTool: body.budget.skillsOtherTool,
              skillsUnowned: body.budget.skillsUnowned,
              skillsUndiscoverable: body.budget.skillsUndiscoverable,
              skills: body.budget.skills.map((skill) => ({
                name: skill.name,
                owner: OWNER[skill.owner],
                tokens: skill.tokens,
                undiscoverable: skill.undiscoverable,
              })),
            },
          }),
    });

    res.json({
      success: true,
      data: {
        machineId: recorded.machineId,
        files: recorded.files,
        /**
         * Echoed so a CLI that reports and sees `0` knows the difference
         * between *nothing landed* and *nothing was connected in the first
         * place*. A number that is always right and never read is cheaper than
         * the support thread it prevents.
         */
        destinationsStamped: recorded.destinationsStamped,
        /**
         * `null` when the report carried no budget - echoed rather than
         * folded to `0`, so `harbor doctor` can tell *this backend recorded no
         * inventory* from *this machine has no skills*.
         */
        skills: recorded.skills,
        machines: 1,
      },
    });
  }
);

/**
 * `GET /workspaces/:workspaceId/context/machines` - the harborloop version each
 * current person's machine last reported, newest first.
 *
 * Versions only. `/guardrails` counts machines that are behind; it never
 * needed a hostname or a name, so none leaves here. People in the workspace only, because a
 * machine of someone who left is not one this workspace can ask to update.
 */
export const listMachineVersions = asyncHandler(
  async (req: AuthRequest, res: Response): Promise<void> => {
    const { workspaceId } = req.params;
    const rows = await prisma.machine.findMany({
      where: {
        workspaceId,
        user: {
          ...editionPeople().peopleWhere(workspaceId),
          isAIEmployee: false,
        },
      },
      select: { cliVersion: true, lastSeenAt: true },
      orderBy: { lastSeenAt: 'desc' },
    });
    res.json({
      success: true,
      data: {
        machines: rows.map((row) => ({
          cliVersion: row.cliVersion,
          lastSeenAt: row.lastSeenAt.toISOString(),
        })),
      },
    });
  }
);
