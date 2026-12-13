import { z } from 'zod';

import {
  SAVED_REF_PATTERN,
  SAVED_REFS_MAX,
  SESSION_LEARNINGS_ID_MAX_CHARS,
  SESSION_LEARNINGS_IDS_MAX,
} from '@/services/session-learnings.service';

import { entityId } from './common.validation';

export const sessionLearningsParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
});

/**
 * `?sessionIds=a,b`: the agent session ids of one chat, comma separated. Each
 * is taken as is, so a bound on count and length is the whole check.
 */
export const sessionLearningsQuerySchema = z.object({
  sessionIds: z
    .string()
    .transform((raw) => [
      ...new Set(
        raw
          .split(',')
          .map((id) => id.trim())
          .filter((id) => id !== '')
      ),
    ])
    .pipe(
      z
        .array(
          z
            .string()
            .max(
              SESSION_LEARNINGS_ID_MAX_CHARS,
              `A session id is at most ${SESSION_LEARNINGS_ID_MAX_CHARS} characters`
            )
        )
        .min(1, 'Name at least one session id')
        .max(
          SESSION_LEARNINGS_IDS_MAX,
          `At most ${SESSION_LEARNINGS_IDS_MAX} session ids`
        )
    ),
});

/**
 * `POST /:learningId/undo`: one learning, by its staged chunk's (or preference's)
 * id, or by the `lrn_`/`pref_` id the agent was shown.
 */
export const sessionLearningUndoParamsSchema = z.object({
  workspaceId: entityId('Invalid workspace ID'),
  learningId: z.union([
    entityId('Invalid learning ID'),
    z.string().regex(SAVED_REF_PATTERN, 'Invalid learning ID'),
  ]),
});

/** `POST /link`: the `lrn_`/`pref_` ids an agent was shown in one chat, and that chat's session id. */
export const sessionLearningsLinkBodySchema = z.object({
  sessionId: z
    .string()
    .trim()
    .min(1, 'Name the chat')
    .max(
      SESSION_LEARNINGS_ID_MAX_CHARS,
      `A session id is at most ${SESSION_LEARNINGS_ID_MAX_CHARS} characters`
    ),
  refs: z
    .array(z.string().regex(SAVED_REF_PATTERN, 'Not an id Harbor gave a save'))
    .min(1, 'Name at least one saved id')
    .max(SAVED_REFS_MAX, `At most ${SAVED_REFS_MAX} saved ids`),
});
