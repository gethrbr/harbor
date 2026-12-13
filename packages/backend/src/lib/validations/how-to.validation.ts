import { z } from 'zod';

import {
  HOW_TO_BODY_MAX,
  HOW_TO_BODY_MIN,
  HOW_TO_TITLE_MAX,
  HOW_TO_TITLE_MIN,
  HOW_TO_WHEN_MAX,
  HOW_TO_WHEN_MIN,
} from '@/lib/how-to/how-to-text';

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

/**
 * A how-to a person writes in the app: the same three fields and ceilings
 * `harbor_save_how_to` takes (`how-to-proxy.controller`). The Space is the one
 * named, else the one the chat's repo is bound to (`originUrl`), else the
 * workspace's only one, as `resolveContextScope` decides.
 */
export const createHowToBodySchema = z.object({
  title: z.string().trim().min(HOW_TO_TITLE_MIN).max(HOW_TO_TITLE_MAX),
  whenToUse: z.string().trim().min(HOW_TO_WHEN_MIN).max(HOW_TO_WHEN_MAX),
  body: z.string().trim().min(HOW_TO_BODY_MIN).max(HOW_TO_BODY_MAX),
  spaceId: entityId('Invalid space ID').optional(),
  originUrl: z.string().max(500).optional(),
});

export type CreateHowToBody = z.infer<typeof createHowToBodySchema>;
