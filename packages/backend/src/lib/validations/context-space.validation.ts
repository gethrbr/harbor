import { z } from 'zod';

import { entityId } from './common.validation';

// Params for the space home.
//
// `spaceId` and not `spaceId`: "Space" is the UI word for a `Space`
// (`useScopeVocabulary` maps `PROJECT → "Space"`), a rename of a noun, not of a
// model. Naming the param after the UI word would be the first place the two
// drift.
export const spaceParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
  spaceId: entityId('Invalid space ID'),
});
