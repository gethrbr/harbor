/**
 * Harbor Handoffs: the three doors Harbor's own hooks and
 * `harbor handoff` use. Save a note, list the ones waiting for this repo, pick one up.
 *
 * Mounted on the `/context` router, so it authenticates inline with the forwarded Bearer
 * (workspace and person from the token, never the URL).
 *
 * A person's own sign-in only. A restricted client (a PUBLIC bearer) runs no hook.
 *
 * Masked on the way out. The note goes straight into a model's context, so people's names
 * and emails pass `modelTransportMasker`, and the text cannot open or close the block it is
 * served in (`scrubAgentFraming`).
 */
import type { Request, Response } from 'express';

import { scrubAgentFraming } from '@/lib/kg/agent-context-tags';
import { modelTransportMasker } from '@/lib/kg/model-transport-mask';
import logger from '@/lib/utils/logger';
import {
  resolveMcpProxyIdentity,
  type VerifiedMcpProxyIdentity,
} from '@/middleware/mcp-proxy-identity';
import {
  displayNameOf,
  HandoffError,
  pickHandoff,
  recentHandoffs,
  saveHandoff,
  waitingHandoffs,
  type HandoffGitState,
  type HandoffWithPeople,
} from '@/services/handoff.service';

/** What a hook or the CLI is shown about one handoff before it is picked. */
interface HandoffSummary {
  readonly id: string;
  readonly goal: string;
  readonly branch: string | null;
  readonly vendor: string | null;
  readonly createdAt: string;
  readonly pickedAt: string | null;
  /** `you`, or the other person who wrote it as the model may see them (a pseudonym). */
  readonly from: string;
  /**
   * The other person's real name, `null` when it is yours. For the line the hook shows the
   * person (systemMessage), never for the model's context, which reads `from`.
   */
  readonly fromName: string | null;
  /** `null` for a handoff to yourself; else who it is for, the same way. */
  readonly to: string | null;
}

interface HandoffFull extends HandoffSummary {
  readonly headSha: string | null;
  readonly note: string;
  readonly gitState: HandoffGitState | null;
}

/** The person behind a hook's own token, or `null` once a refusal is written. */
async function personOf(
  req: Request,
  res: Response
): Promise<VerifiedMcpProxyIdentity | null> {
  const identity = await resolveMcpProxyIdentity(req, res);
  if (!identity) return null; // already wrote 401/403
  if (identity.profile !== 'LOCAL') {
    res.status(403).json({
      success: false,
      error:
        'Handoffs are saved from Harbor’s own CLI hooks, not from this client.',
    });
    return null;
  }
  return identity;
}

function optionalString(value: unknown): string | null | 'invalid' {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' ? value : 'invalid';
}

function gitStateOf(value: unknown): HandoffGitState | null | 'invalid' {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') return 'invalid';
  const { dirty, unpushed } = value as { dirty?: unknown; unpushed?: unknown };
  if (
    !Array.isArray(dirty) ||
    !dirty.every((path) => typeof path === 'string')
  ) {
    return 'invalid';
  }
  if (
    unpushed !== null &&
    unpushed !== undefined &&
    !Number.isInteger(unpushed)
  ) {
    return 'invalid';
  }
  return {
    dirty: dirty as string[],
    unpushed: typeof unpushed === 'number' ? unpushed : null,
  };
}

function refuse(res: Response, error: unknown, what: string): void {
  if (error instanceof HandoffError) {
    res.status(error.status).json({ success: false, error: error.message });
    return;
  }
  logger.error(`handoff ${what} failed`, {
    error: error instanceof Error ? error.message : String(error),
  });
  res.status(500).json({
    success: false,
    error: `Harbor could not ${what} the handoff because of a server error. Try again in a minute.`,
  });
}

function summaryOf(
  row: HandoffWithPeople,
  callerId: string,
  text: (value: string) => string
): HandoffSummary {
  return {
    id: row.id,
    goal: scrubAgentFraming(text(row.goal)),
    branch: row.branch,
    vendor: row.vendor,
    createdAt: row.createdAt.toISOString(),
    pickedAt: row.pickedAt?.toISOString() ?? null,
    from:
      row.userId === callerId
        ? 'you'
        : scrubAgentFraming(text(displayNameOf(row.user))),
    fromName: row.userId === callerId ? null : displayNameOf(row.user),
    to:
      row.toUser === null
        ? null
        : row.toUser.id === callerId
          ? 'you'
          : scrubAgentFraming(text(displayNameOf(row.toUser))),
  };
}

function fullOf(
  row: HandoffWithPeople,
  callerId: string,
  text: (value: string) => string
): HandoffFull {
  const state = gitStateOf(row.gitState);
  return {
    ...summaryOf(row, callerId, text),
    headSha: row.headSha,
    note: scrubAgentFraming(text(row.note)),
    gitState: state === 'invalid' ? null : state,
  };
}

/** `POST /context/handoffs`: save the note the agent just wrote. */
export const postHandoff = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await personOf(req, res);
  if (!identity) return;

  const body = (req.body ?? {}) as Record<string, unknown>;
  const { originUrl, goal, note } = body;
  if (typeof originUrl !== 'string' || originUrl.trim() === '') {
    res
      .status(400)
      .json({ success: false, error: 'originUrl must be a non-empty string' });
    return;
  }
  if (typeof goal !== 'string' || typeof note !== 'string') {
    res
      .status(400)
      .json({ success: false, error: 'goal and note must be strings' });
    return;
  }
  const branch = optionalString(body.branch);
  const headSha = optionalString(body.headSha);
  const vendor = optionalString(body.vendor);
  const sessionId = optionalString(body.sessionId);
  const to = optionalString(body.to);
  const gitState = gitStateOf(body.gitState);
  if ([branch, headSha, vendor, sessionId, to, gitState].includes('invalid')) {
    res.status(400).json({
      success: false,
      error:
        'branch, headSha, vendor, sessionId and to must be strings, and gitState must be { dirty: string[], unpushed: integer | null }',
    });
    return;
  }

  try {
    const row = await saveHandoff({
      workspaceId: identity.workspaceId,
      userId: identity.userId,
      originUrl,
      goal,
      note,
      branch: branch as string | null,
      headSha: headSha as string | null,
      vendor: vendor as string | null,
      sessionId: sessionId as string | null,
      gitState: gitState as HandoffGitState | null,
      to: to as string | null,
    });
    // An echo of what the caller sent in this request, minus secrets, plus the other person it
    // went to by name: the Stop hook shows this to the person only (`systemMessage`), and
    // they need to see they handed it to the right Dana. Nothing here enters a model.
    res.status(200).json({
      success: true,
      handoff: summaryOf(row.handoff, identity.userId, (value) => value),
      recipient:
        row.recipient === null
          ? null
          : {
              name: row.recipient.displayName,
              notified: row.recipient.notified,
            },
    });
  } catch (error) {
    refuse(res, error, 'save');
  }
};

/**
 * `GET /context/handoffs`: with `originUrl`, the caller's handoffs waiting on that repo, on any
 * branch (a `branch` older CLIs send is ignored); without it, the caller's latest ones, picked or
 * not.
 */
export const getHandoffs = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await personOf(req, res);
  if (!identity) return;
  const query = req.query as Record<string, unknown>;
  const originUrl =
    typeof query.originUrl === 'string' ? query.originUrl : null;
  const sessionId =
    typeof query.sessionId === 'string' ? query.sessionId : null;

  try {
    const rows =
      originUrl !== null
        ? await waitingHandoffs({
            workspaceId: identity.workspaceId,
            userId: identity.userId,
            originUrl,
            sessionId,
          })
        : await recentHandoffs({
            workspaceId: identity.workspaceId,
            userId: identity.userId,
          });
    const masker = await modelTransportMasker(identity.workspaceId);
    res.status(200).json({
      success: true,
      handoffs: rows.map((row) =>
        summaryOf(row, identity.userId, (value) => masker.text(value))
      ),
    });
  } catch (error) {
    refuse(res, error, 'list');
  }
};

/** `POST /context/handoffs/:id/pick`: load one into the session that asked. */
export const postHandoffPick = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await personOf(req, res);
  if (!identity) return;
  const id = typeof req.params.id === 'string' ? req.params.id : '';
  if (id === '') {
    res.status(400).json({ success: false, error: 'a handoff id is required' });
    return;
  }
  const vendor = optionalString((req.body ?? {}).vendor);

  try {
    const row = await pickHandoff({
      workspaceId: identity.workspaceId,
      userId: identity.userId,
      id,
      vendor: vendor === 'invalid' ? null : vendor,
    });
    const masker = await modelTransportMasker(identity.workspaceId);
    res.status(200).json({
      success: true,
      handoff: fullOf(row, identity.userId, (value) => masker.text(value)),
    });
  } catch (error) {
    refuse(res, error, 'pick up');
  }
};
