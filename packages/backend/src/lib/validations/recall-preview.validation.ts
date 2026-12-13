import { z } from 'zod';

import { entityId } from './common.validation';

/** A prompt longer than this is not typed into the box; the hook sends it whole. */
export const RECALL_PREVIEW_MAX_CHARS = 20_000;

export const recallPreviewParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

/**
 * The words typed, the folder (its git remote, which finds its Space as the
 * hook's `originUrl` does, or the scanned repo's id in the knowledge summary,
 * whose remote the scan recorded) and the agent the chat runs (`claude`,
 * `codex`...; a name Harbor does not know skips nothing, as an older hook's
 * none does).
 */
export const recallPreviewBodySchema = z.object({
  taskContext: z
    .string({ error: 'taskContext must be a string' })
    .trim()
    .min(1, 'taskContext must not be empty')
    .max(
      RECALL_PREVIEW_MAX_CHARS,
      `taskContext is at most ${RECALL_PREVIEW_MAX_CHARS} characters`
    ),
  originUrl: z.string().trim().min(1).max(2048).optional(),
  repoId: z.string().trim().min(1).max(128).optional(),
  agent: z.string().trim().min(1).max(32).optional(),
});

export type RecallPreviewBody = z.infer<typeof recallPreviewBodySchema>;
