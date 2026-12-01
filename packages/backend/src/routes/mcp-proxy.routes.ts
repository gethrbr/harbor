import { timingSafeEqual } from 'node:crypto';

import { Router, RequestHandler } from 'express';

import { postHandoffProxy } from '../controllers/handoff-proxy.controller';
import { saveHowToProxy } from '../controllers/how-to-proxy.controller';
import {
  getKnowledgeProxy,
  postContextCitation,
} from '../controllers/mcp-proxy.controller';
import { revokeOwnMcpToken } from '../controllers/mcp-setup.controller';
import {
  recordLearningProxy,
  revokeLearningProxy,
} from '../controllers/staging.controller';

const router = Router({ mergeParams: true });

// #8 - `harbor logout` / `harbor uninstall`: the MCP key in the Authorization
// header revokes itself. MCP Bearer token auth (not x-mcp-secret)
// (`McpSetupService.revokeOwnToken`).
const revokeOwnTokenHandler: RequestHandler = async (req, res, next) => {
  try {
    await revokeOwnMcpToken(req, res);
  } catch (error) {
    next(error);
  }
};
router.delete('/setup/token', revokeOwnTokenHandler);

// Bearer-token endpoints. Each handler verifies the JWT internally so they sit
// ABOVE the x-mcp-secret gate that fronts the rest of this router.
export const wrap =
  (
    fn: (
      req: Parameters<RequestHandler>[0],
      res: Parameters<RequestHandler>[1]
    ) => Promise<void>
  ): RequestHandler =>
  async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };

// Session learnings: agent-driven recording and revoke. The MCP server's
// learning tools call here.
router.post('/session-learnings/record', wrap(recordLearningProxy));
router.post('/session-learnings/revoke', wrap(revokeLearningProxy));

// `harbor_save_how_to`. Above the secret gate with the other
// capture write, for the same reason: the forwarded bearer is the identity.
router.post('/how-tos/save', wrap(saveHowToProxy));

// `harbor_handoff` (save, list, pick by body action). Above the
// secret gate for the same reason: the forwarded bearer is the person, and the
// controller refuses a key with no person behind it itself.
router.post('/handoffs', wrap(postHandoffProxy));

// The return leg. `harbor_*` tools forward the
// `applied: [3, 7]` ordinals the agent named; the session comes from the token
// claim, never the body. Bearer auth (above the secret gate) so the MCP server
// reaches it with the caller's own forwarded JWT.
router.post('/context/citation', wrap(postContextCitation));

// Auth middleware for MCP internal proxy - timing-safe secret comparison.
const mcpProxySecretAuth: RequestHandler = (req, res, next) => {
  const secret = req.headers['x-mcp-secret'];
  const expectedSecret = process.env.MCP_SECRET;
  if (!expectedSecret) {
    res.status(500).json({ error: 'MCP_SECRET not configured' });
    return;
  }
  if (!secret || typeof secret !== 'string') {
    res.status(401).json({ error: 'Unauthorized MCP Proxy request' });
    return;
  }
  const secretBuf = Buffer.from(secret);
  const expectedBuf = Buffer.from(expectedSecret);
  if (
    secretBuf.length !== expectedBuf.length ||
    !timingSafeEqual(secretBuf, expectedBuf)
  ) {
    res.status(401).json({ error: 'Unauthorized MCP Proxy request' });
    return;
  }
  next();
};

router.use(mcpProxySecretAuth);

// The routes below all serve both MCP profiles, so the secret does all of this
// half's work and the profile check lives in `staging.controller#authenticate`.
// See `lib/mcp/mcp-profile.ts`.

const getKnowledgeHandler: RequestHandler = async (req, res, next) => {
  try {
    await getKnowledgeProxy(req, res);
  } catch (error) {
    next(error);
  }
};

router.post('/get-knowledge', getKnowledgeHandler);

export default router;
