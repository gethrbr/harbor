import { z } from 'zod';

import { entityId } from './common.validation';

/** The app's how-to routes. */

export const howToListParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

export const howToParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
  howToId: entityId('Invalid how-to ID'),
});

export const howToRevisionParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
  howToId: entityId('Invalid how-to ID'),
  version: z.coerce.number().int().min(1).max(100_000),
});

export const revertHowToBodySchema = z.object({
  version: z.number().int().min(1).max(100_000),
});

/**
 * Review's Space picker on a held edit: the Space the page goes live in.
 * Optional, so an approve with no body is valid.
 */
export const approveHowToRevisionBodySchema = z
  .object({
    spaceId: entityId('Invalid space ID').optional(),
  })
  .default({});

export type ApproveHowToRevisionBody = z.infer<
  typeof approveHowToRevisionBodySchema
>;
