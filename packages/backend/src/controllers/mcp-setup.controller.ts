import { performance } from 'node:perf_hooks';

import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { AuthRequest } from '@/lib/types/auth';
import logger from '@/lib/utils/logger';
import {
  publishPerfTiming,
  timeSpan,
  withPerfTiming,
} from '@/lib/utils/perf-timing';
import { logError } from '@/lib/utils/promise-safety';
import { asyncHandler } from '@/middleware/async-handler';
import { serviceRegistry } from '@/services/service-registry';

export const generateMcpToken = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;
      const { provider } = req.body;

      const result = await serviceRegistry
        .getMcpSetupService()
        .generateToken(userId, workspaceId, provider);

      res.status(201).json({ success: true, data: result });
    } catch (error) {
      logError(
        error,
        `McpSetupController.generateMcpToken - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

/**
 * `?provider=<enum>` revokes ONE client's connections; omitted
 * revokes all of this user's in the workspace (the pre-existing behaviour, and
 * still what the Settings "Revoke" affordance means). The value is validated
 * against the same closed enum as minting, so a typo is a 400 rather than a
 * silent no-op that reads like a successful revoke.
 */
export const revokeMcpToken = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;
      const provider =
        typeof req.query.provider === 'string' ? req.query.provider : undefined;

      await serviceRegistry
        .getMcpSetupService()
        .revokeToken(userId, workspaceId, provider);

      res.json({ success: true });
    } catch (error) {
      logError(
        error,
        `McpSetupController.revokeMcpToken - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

export const getMcpConnectionStatus = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const userId = req.user!.id;

      const status = await serviceRegistry
        .getMcpSetupService()
        .getConnectionStatus(userId, workspaceId);

      res.json({ success: true, data: status });
    } catch (error) {
      logError(
        error,
        `McpSetupController.getMcpConnectionStatus - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

/**
 * V1.6 - org-brain dashboard stats. Merges the manifest-derived figures
 * (brain size / growth / top rules) from the KG service with the served-total
 * (sum of active `mcpConnection.injectionCount`) from the MCP-setup service.
 * Readable by anyone in the workspace (aggregate, non-sensitive) - the per-person breakdown
 * stays gated on manage rights on `listConnectedMembers`.
 *
 * Security: the top rules
 * quote each rule, so the figures count only the Spaces this caller reaches.
 */
export const getBrainStats = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const [stats, served] = await Promise.all([
        serviceRegistry
          .getKnowledgeGraphService()
          .getWorkspaceBrainStats({ workspaceId, readableSpaceIds }),
        serviceRegistry
          .getMcpSetupService()
          .getTotalInjectionCount(workspaceId),
      ]);

      res.json({
        success: true,
        data: {
          totalAtoms: stats?.totalAtoms ?? 0,
          addedThisWeek: stats?.addedThisWeek ?? 0,
          served,
          topRules: stats?.topRules ?? [],
        },
      });
    } catch (error) {
      logError(
        error,
        `McpSetupController.getBrainStats - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

/**
 * Org-brain map (god-nodes, Louvain communities, cross-cluster surprises,
 * suggested questions). Read-only aggregate analytics over the KG graph →
 * readable by anyone in the workspace, same gate as `getBrainStats`. `data` is `null` for a cold
 * workspace so the dashboard renders its empty state.
 *
 * Security: hubs, clusters and surprises each name an atom, so the map is drawn
 * from the Spaces this caller reaches, as the manifest read is.
 */
export const getBrainMap = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      // Publishes `Server-Timing` so its cost is attributable from the
      // browser. It shares the workspace manifest read with
      // `/v1/kg/workspaces/:id/manifest`, which also publishes spans, so the two
      // are comparable.
      const startedAt = performance.now();
      const { result: brainMap, spans } = await withPerfTiming(() =>
        timeSpan('brain-map-build', () =>
          serviceRegistry
            .getKnowledgeGraphService()
            .getWorkspaceBrainMap({ workspaceId, readableSpaceIds })
        )
      );
      publishPerfTiming(req, res, 'brain-map', spans, startedAt);

      res.json({ success: true, data: brainMap });
    } catch (error) {
      logError(
        error,
        `McpSetupController.getBrainMap - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

interface McpTokenPayload {
  sub: string;
  workspaceId: string;
  type: string;
  jti: string;
}

/**
 * The jti of the MCP key in the Authorization header, or null after answering
 * the refusal.
 */
function verifiedMcpKeyJti(req: Request, res: Response): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ success: false, error: 'Missing Bearer token' });
    return null;
  }

  const token = authHeader.slice(7);
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    res
      .status(500)
      .json({ success: false, error: 'JWT_SECRET not configured' });
    return null;
  }

  let payload: McpTokenPayload;
  try {
    payload = jwt.verify(token, jwtSecret, {
      algorithms: ['HS256'],
    }) as McpTokenPayload;
  } catch {
    res.status(401).json({ success: false, error: 'Invalid or expired token' });
    return null;
  }

  if (payload.type !== 'mcp') {
    res.status(401).json({ success: false, error: 'Not an MCP token' });
    return null;
  }

  if (!payload.jti) {
    res.status(400).json({ success: false, error: 'Token missing JTI' });
    return null;
  }
  return payload.jti;
}

/**
 * DELETE /v1/mcp-proxy/setup/token - #8: the key in the Authorization header
 * revokes itself. `harbor logout` and `harbor uninstall` call this for every
 * key on the machine before deleting it locally, so a copy left behind
 * (a backup, a synced dotfile) stops working too. See
 * `McpSetupService.revokeOwnToken` for why the key, not a session, is the proof.
 */
export const revokeOwnMcpToken = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const jti = verifiedMcpKeyJti(req, res);
    if (!jti) return;

    const result = await serviceRegistry
      .getMcpSetupService()
      .revokeOwnToken(jti);

    res.json({ success: true, data: result });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('McpSetupController.revokeOwnMcpToken error', {
      error: message,
    });
    res.status(500).json({ success: false, error: 'Revoke failed' });
  }
};
