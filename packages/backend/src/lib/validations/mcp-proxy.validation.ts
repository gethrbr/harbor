/**
 * Request schemas for `/v1/mcp-proxy/*` (`routes/mcp-proxy.routes.ts`).
 *
 * The caller is Harbor's own MCP server (`packages/mcp-server/src/tools/`),
 * which checks each tool's arguments with its own schema before it calls
 * here. These mirror those bounds, so nothing a tool accepts is refused, and
 * hold them for anyone who calls the route directly with a token. The objects
 * are not `.strict()`: an MCP server newer than this app may send a field this
 * one does not read, and it is dropped rather than refused.
 *
 * The handlers keep their finer checks (a learning's `until` must name a
 * future day, a revoke needs an `id` or a `contentMatch`), with the messages
 * an agent is shown. Nothing is trimmed or coerced here.
 *
 * `POST /handoffs` and `POST /how-tos/save` are not here: their handlers
 * already check the whole body against a schema, after the token, and answer
 * in words the agent reads back to its person.
 */

import { z } from 'zod';

import { emptyBodySchema } from './common.validation';

/** The MCP session id the transport carries. */
const SESSION_ID_MAX = 200;
const ORIGIN_URL_MAX = 2_048;
/** A Space id; the tools cap it at 100. */
const SPACE_ID_MAX = 100;
/** Citation lists: the tools send at most 100. */
const ORDINALS_MAX = 1_000;

const nonBlank = (max: number): z.ZodString =>
  z.string().max(max).regex(/\S/, 'must not be empty');

const ordinals = z.array(z.number()).max(ORDINALS_MAX);

/**
 * `POST /get-knowledge`. The tool also sends the ids it holds; the handler
 * takes the workspace and the person from the token, never from these.
 */
export const getKnowledgeBodySchema = z.object({
  taskContext: z.string().max(2_000).optional(),
  spaceId: z.string().max(SPACE_ID_MAX).nullable().optional(),
  originUrl: z.string().max(ORIGIN_URL_MAX).nullable().optional(),
  howTo: z.string().max(200).optional(),
  workspaceId: z.string().max(200).nullable().optional(),
  agentId: z.string().max(200).nullable().optional(),
  userId: z.string().max(200).nullable().optional(),
});

/** `POST /context/citation`. `applied` is always sent, even empty. */
export const contextCitationBodySchema = z.object({
  applied: ordinals,
  noise: ordinals.optional(),
  wrong: z
    .array(
      z.object({
        ordinal: z.number(),
        reason: z.string().max(2_000).optional(),
      })
    )
    .max(ORDINALS_MAX)
    .optional(),
});

/** `scope`: the workspace, a Space, or the pre-rename Project shape. */
const captureScope = z.union([
  z.object({ level: z.literal('workspace') }).strict(),
  z
    .object({
      level: z.literal('space'),
      spaceId: z.string().max(SPACE_ID_MAX),
    })
    .strict(),
  z
    .object({
      level: z.literal('project'),
      projectId: z.string().max(SPACE_ID_MAX),
    })
    .strict(),
]);

/**
 * `evidence`. Entries are checked one by one by `readCaptureEvidence`, which
 * trims them first, so the per-entry bounds here leave room for whitespace.
 */
const captureEvidence = z.object({
  files: z.array(z.string().max(2_000)).max(10).nullable().optional(),
  snippets: z.array(z.string().max(4_000)).max(5).nullable().optional(),
  atomIds: z.array(z.string().max(400)).max(10).nullable().optional(),
  statedBy: z.string().max(4_000).nullable().optional(),
});

/** `POST /session-learnings/record` (`harbor_record_learning`). */
export const recordLearningBodySchema = z.object({
  sessionId: nonBlank(SESSION_ID_MAX),
  // `PREFERENCE` is a person's own, kept apart from the four kinds.
  kind: z.enum(['CONVENTION', 'PATTERN', 'GOTCHA', 'FACT', 'PREFERENCE']),
  content: nonBlank(8_000),
  domain: z.enum(['ENGINEERING', 'NON_ENGINEERING']).nullable().optional(),
  evidence: captureEvidence.nullable().optional(),
  spaceId: z.string().max(SPACE_ID_MAX).nullable().optional(),
  scope: captureScope.nullable().optional(),
  autoPost: z.boolean().optional(),
  originUrl: z.string().max(ORIGIN_URL_MAX).optional(),
  until: z.string().max(80).nullable().optional(),
  replaces: z.string().max(200).nullable().optional(),
  checked: z
    .array(
      z.object({
        against: z.string().max(200),
        relation: z.enum(['same', 'narrower', 'new', 'reverses']),
      })
    )
    .max(5)
    .nullable()
    .optional(),
});

/** `POST /session-learnings/revoke` (`harbor_revoke_learning`). */
export const revokeLearningBodySchema = z.object({
  sessionId: nonBlank(SESSION_ID_MAX),
  id: z.string().max(200).optional(),
  contentMatch: z.string().max(200).optional(),
  reason: z.string().max(2_000).optional(),
});

/** `DELETE /setup/token`: the key in the header is the whole request. */
export const revokeOwnTokenBodySchema = emptyBodySchema;
