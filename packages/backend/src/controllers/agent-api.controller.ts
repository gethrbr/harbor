// The agent API's guardrail half: what an agent reads and reports
// about the workspace's rules over plain HTTP, with a LOCAL token.
//
//   GET  /context/guardrails - the enforcing rule set, for `init --headless`.
//   POST /context/agent/guardrails/fires - what that rule set stopped, from the container.
//
// Auth: `resolveMcpProxyIdentity`, like the rest of this router. It verifies the
// token, checks revocation, re-reads access and asks the edition whether the workspace may use it, and the
// workspace comes from the token claim only.

import type { Request, Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { modelTransportMasker } from '@/lib/kg/model-transport-mask';
import logger from '@/lib/utils/logger';
import {
  ingestFiresSchema,
  wantsSpaceRules,
} from '@/lib/validations/guardrail.validation';
import { resolveMcpProxyIdentity } from '@/middleware/mcp-proxy-identity';
import { serviceRegistry } from '@/services/service-registry';

/**
 * The free text a guardrail carries to the agent it refuses: its rule and its
 * remedy. `matcher` and `evidence` are structure, and masking the matcher would
 * change what it matches.
 */
const GUARDRAIL_TEXT_FIELDS = ['title', 'remedy'] as const;

/**
 * `GET /context/guardrails` - the enforcing rule set, for a machine with no
 * browser session (`harborloop init --headless`). The body is exactly
 * `GET /workspaces/:id/context/guardrails/sync`'s, so the CLI parses both with
 * one reader.
 *
 * LOCAL tokens only (and, in the hosted edition, its workspace keys). The check is
 * this handler's own: `resolveMcpProxyIdentity` resolves the profile and
 * enforces nothing on it.
 */
export const getAgentGuardrails = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await resolveMcpProxyIdentity(req, res);
  if (!identity) return;
  if (identity.profile !== 'LOCAL') {
    res.status(403).json({
      success: false,
      error: 'This endpoint is not available to this MCP client',
    });
    return;
  }

  const { workspaceId, userId } = identity;
  try {
    // Space isolation, the same filter the sync route applies: a rule scoped to
    // a Space the person behind the token cannot read does not travel.
    const readableSpaceIds = await visibleSpaceIds(userId, workspaceId);
    // Space rules only to a machine that can scope them, with the repo map
    // its hook reads a Space from. `GuardrailService.syncSet`.
    const service = serviceRegistry.getGuardrailService();
    const spaces = wantsSpaceRules(req.query);
    const guardrails = await service.syncSet(workspaceId, readableSpaceIds, {
      spaces,
    });

    // The title and remedy are what a refused agent is told, so they are
    // model-bound, and this token may be held on a machine other than this one.
    const masker = await modelTransportMasker(workspaceId);
    res.json({
      success: true,
      data: masker.rows(guardrails, GUARDRAIL_TEXT_FIELDS),
      ...(spaces
        ? {
            repoSpaces: await service.repoSpaces(workspaceId, readableSpaceIds),
          }
        : {}),
    });
  } catch (error: unknown) {
    logger.error('[agent-api] guardrail sync failed', {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    res
      .status(500)
      .json({ success: false, error: 'Failed to load guardrails' });
  }
};

/**
 * `POST /context/agent/guardrails/fires` - what the guardrail hook stopped, sent
 * from a machine that holds no runner token. Without this route the fire would
 * stay in that machine's
 * `~/.harbor/guardrail-fires.jsonl`, because the signed-in route takes a cloud
 * session or a runner token and `init --headless` writes neither.
 *
 * The signed-in route's body and the signed-in route's service call. Both doors
 * land in one table under one set of redaction predicates (`ingestFiresSchema`
 * re-runs them on arrival); only the auth differs. The workspace comes from the
 * token.
 */
export const postAgentGuardrailFires = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await resolveMcpProxyIdentity(req, res);
  if (!identity) return;
  if (identity.profile !== 'LOCAL') {
    res.status(403).json({
      success: false,
      error: 'This endpoint is not available to this MCP client',
    });
    return;
  }
  const parsed = ingestFiresSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: 'Invalid body',
      details: parsed.error.flatten(),
    });
    return;
  }

  const { workspaceId, userId } = identity;
  try {
    const result = await serviceRegistry.getGuardrailService().ingestFires(
      workspaceId,
      userId,
      parsed.data.originUrl ?? null,
      parsed.data.fires.map((fire) => ({
        ...fire,
        firedAt: new Date(fire.firedAt),
      }))
    );
    res.json({ success: true, data: result });
  } catch (error: unknown) {
    logger.error('[agent-api] guardrail fire ingest failed', {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    res
      .status(500)
      .json({ success: false, error: 'Failed to record guardrail fires' });
  }
};
