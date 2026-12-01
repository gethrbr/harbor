import { z } from 'zod';

import { entityId } from './common.validation';

export const preferencesParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

export const preferenceIdParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
  id: entityId('Invalid preference ID'),
});
