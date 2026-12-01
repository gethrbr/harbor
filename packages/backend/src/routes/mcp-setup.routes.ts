import { Router } from 'express';

import {
  generateMcpToken,
  getBrainMap,
  getBrainStats,
  getMcpConnectionStatus,
  revokeMcpToken,
} from '@/controllers/mcp-setup.controller';
import {
  generateTokenSchema,
  revokeTokenQuerySchema,
  workspaceParamsSchema,
} from '@/lib/validations/mcp-setup.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const router = Router({ mergeParams: true });

router.post(
  '/token',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(generateTokenSchema, 'body'),
  generateMcpToken
);

// `?provider=` is optional and narrows the revoke to one client.
// Validated against the same closed enum as the mint above - an unknown
// provider must 400, not quietly match zero rows and answer `{success:true}`.
router.delete(
  '/token',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(revokeTokenQuerySchema, 'query'),
  revokeMcpToken
);

router.get(
  '/status',
  validateSchema(workspaceParamsSchema, 'params'),
  getMcpConnectionStatus
);

// How the brain has grown: counts, nothing sensitive.
router.get(
  '/brain-stats',
  validateSchema(workspaceParamsSchema, 'params'),
  getBrainStats
);

// Org-brain map (hubs / clusters / surprises). Same workspace-level gate as
// brain-stats: read-only aggregate analytics, nothing per-person.
router.get(
  '/brain-map',
  validateSchema(workspaceParamsSchema, 'params'),
  getBrainMap
);

export default router;
