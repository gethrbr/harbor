import { Router } from 'express';

import {
  getAgentSettings,
  getUnusedRetirePreview,
  updateAgentSettings,
} from '@/controllers/workspace-agent-settings.controller';
import { validateSchema } from '@/lib/validations/validate-schema';
import {
  workspaceParamsSchema,
  updateAgentSettingsSchema,
  unusedRetirePreviewQuerySchema,
} from '@/lib/validations/workspace-agent-settings.validation';

const router = Router({ mergeParams: true });

// `reviewPolicy` and `kgAutoMode` decide what happens to captures from every surface, so these
// routes have no feature flag.

// GET /agent-settings: the full settings.
router.get(
  '/',
  validateSchema(workspaceParamsSchema, 'params'),
  getAgentSettings
);

// GET /agent-settings/unused-retire-preview?days=90
// It is a literal path and there are no `/:param` routes in this router, so
// ordering is not load-bearing here.
router.get(
  '/unused-retire-preview',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(unusedRetirePreviewQuerySchema, 'query'),
  getUnusedRetirePreview
);

// PUT /agent-settings: change the settings
router.put(
  '/',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(updateAgentSettingsSchema, 'body'),
  updateAgentSettings
);

// A person's own preferences are protected as an invariant, not a setting: a
// Tier-A personal preference is exempt from the workspace mode in
// `decideAutoInsert`.

export default router;
