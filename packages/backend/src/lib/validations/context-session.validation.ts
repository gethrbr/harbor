/**
 * Request schemas for the bare-CLI / IDE loop, `/v1/context/*`
 * (`routes/context-session.routes.ts`).
 *
 * Every caller here is a hook Harbor installed on someone's machine
 * (`packages/cli/src/hooks/`). A request this refuses is recall, a report or a
 * handoff that silently does not happen for that person, so each schema takes
 * every field those hooks send, in the types they send it. The objects are not
 * `.strict()`: a newer CLI talking to an older local app may add a field, and an
 * unknown field is dropped here rather than refused.
 *
 * Bounds sit well above what a hook sends (it cuts most text itself) and the
 * handlers keep their own finer caps: these only keep a request to the shape
 * and size a hook could produce. No field is trimmed or coerced, so a handler
 * reads exactly what it read before.
 */

import { z } from 'zod';

import { GUARDED_ACTIONS } from '@/lib/kg/action-guard-rules';

import { entityId } from './common.validation';

/** A git remote, or the reserved key the hooks send outside a repo. */
const ORIGIN_URL_MAX = 2_048;
/** A folder or file path on the person's machine. */
const PATH_MAX = 4_096;
/** A host's session id (a UUID on every host today). */
const SESSION_ID_MAX = 200;
/**
 * A prompt or a command the hook does not cut. The JSON body limit (5 MB,
 * `json-entry-limit.ts`) is the real ceiling; this keeps one field under it.
 */
const UNCUT_TEXT_MAX = 1_000_000;
/** The turn before a prompt; the hook sends a few thousand characters. */
const CONVERSATION_MAX = 100_000;
/** Lists the hook already caps at 100 or fewer. */
const LIST_MAX = 1_000;
/** An id the server minted or a host gave (`lrn_…`, a served-set key). */
const KEY_MAX = 200;

/** Not empty and not only whitespace, as every handler here demands. */
const nonBlank = (max: number): z.ZodString =>
  z.string().max(max).regex(/\S/, 'must not be empty');

const sessionId = nonBlank(SESSION_ID_MAX);
const originUrl = z.string().max(ORIGIN_URL_MAX);

/**
 * The coding agent a hook runs under (`hostAgentName()`), or `null` when it
 * cannot tell. A name the server does not know skips nothing
 * (`parseHostAgent`), so any short lowercase name is accepted.
 */
const hostAgent = z
  .string()
  .regex(/^[a-z0-9_-]{1,40}$/)
  .nullable();

/** A citation number the server issued. */
const ordinal = z.number();
const ordinals = z.array(ordinal).max(LIST_MAX);

/** One `wrong:` entry: the number and the agent's one line on why. */
const wrongFlag = z.object({
  ordinal,
  reason: z.string().max(10_000).optional(),
});

/** `POST /context/session-bundle`. */
export const sessionBundleBodySchema = z.object({
  // Empty on Cursor's session start, which asks for the always-on rules only.
  taskContext: z.string().max(UNCUT_TEXT_MAX),
  sessionId,
  originUrl: originUrl.optional(),
  cwd: z.string().max(PATH_MAX).nullable().optional(),
  deadlineMs: z.number().min(0).max(600_000).optional(),
  charBudget: z.number().min(0).max(1_000_000).optional(),
  includeAlwaysInject: z.boolean().optional(),
  toolContext: z.boolean().optional(),
  toolPath: z.string().max(PATH_MAX).nullable().optional(),
  lookupTerms: z.array(z.string().max(1_000)).max(100).nullable().optional(),
  fileOnlyReads: z.boolean().optional(),
  fileOnly: z.boolean().optional(),
  restore: z.boolean().optional(),
  conversation: z.string().max(CONVERSATION_MAX).optional(),
  thinPrompt: z.boolean().optional(),
  agent: hostAgent.optional(),
  toolServedKeys: z.array(z.string().max(KEY_MAX)).max(LIST_MAX).optional(),
});

/** `POST /context/session-report`. */
export const sessionReportBodySchema = z.object({
  sessionId,
  citedOrdinals: ordinals.nullable().optional(),
  scraperSentinels: z.array(z.string().max(100)).max(100).optional(),
  learningRefs: z.array(z.string().max(KEY_MAX)).max(LIST_MAX).optional(),
  interim: z.boolean().optional(),
  mcpServed: z
    .array(
      z.object({
        sessionKey: z.string().max(KEY_MAX),
        ordinals,
      })
    )
    .max(LIST_MAX)
    .nullable()
    .optional(),
  // One per subagent the session handed its rules to. The hook's queue has no
  // cap of its own, so this one is generous; the server reads the first 20.
  subagentServed: z
    .array(
      z.object({
        agentId: z.string().max(KEY_MAX),
        ordinals,
        chars: z.number().min(0).optional(),
      })
    )
    .max(LIST_MAX)
    .nullable()
    .optional(),
  noiseOrdinals: ordinals.nullable().optional(),
  wrongFlags: z.array(wrongFlag).max(LIST_MAX).nullable().optional(),
});

/** `POST /context/correction`. `said` keeps the handler's own 4,000 cap. */
export const correctionBodySchema = z.object({
  sessionId,
  said: nonBlank(4_000),
  answer: z.string().max(CONVERSATION_MAX).optional(),
  originUrl: originUrl.optional(),
  agent: hostAgent.optional(),
});

/**
 * `GET /context/loop-metrics`. Query values stay strings: the handler parses
 * `windowDays` itself and caps it at 365.
 */
export const loopMetricsQuerySchema = z.object({
  originUrl: originUrl.optional(),
  windowDays: z
    .string()
    .regex(/^\d{1,6}$/, 'windowDays must be a whole number of days')
    .optional(),
});

/** `GET /context/action-rules?action=…`. */
export const actionRulesQuerySchema = z.object({
  action: z.enum(GUARDED_ACTIONS),
  originUrl: originUrl.optional(),
});

/** `POST /context/action-fit`. The handler cuts the command to 2,000 characters. */
export const actionFitBodySchema = z.object({
  action: z.enum(GUARDED_ACTIONS),
  command: nonBlank(UNCUT_TEXT_MAX),
  ruleIds: z.array(z.string().max(KEY_MAX)).max(LIST_MAX),
  cwd: z.string().max(PATH_MAX).optional(),
  originUrl: originUrl.optional(),
});

/** `GET /context/guardrails`. `?spaces=1` is the only value a CLI sends. */
export const agentGuardrailsQuerySchema = z.object({
  spaces: z.literal('1').optional(),
});

/** A handoff field a hook may send as a string or `null`. */
const optionalLabel = (
  max: number
): z.ZodOptional<z.ZodNullable<z.ZodString>> =>
  z.string().max(max).nullable().optional();

/**
 * `POST /context/handoffs`. The service cuts the goal to 200 characters, the
 * note to 6,000 and the paths to 50, so the bounds here only stop a body no
 * hook writes.
 */
export const handoffSaveBodySchema = z.object({
  originUrl: nonBlank(ORIGIN_URL_MAX),
  goal: z.string().max(20_000),
  note: z.string().max(100_000),
  branch: optionalLabel(1_000),
  headSha: optionalLabel(200),
  vendor: optionalLabel(100),
  sessionId: optionalLabel(SESSION_ID_MAX),
  to: optionalLabel(320),
  gitState: z
    .object({
      dirty: z.array(z.string().max(PATH_MAX)).max(10_000),
      unpushed: z.number().int().min(0).nullable().optional(),
    })
    .nullable()
    .optional(),
});

/** `GET /context/handoffs`. `branch` is what older CLIs still send; it is ignored. */
export const handoffListQuerySchema = z.object({
  originUrl: originUrl.optional(),
  sessionId: z.string().max(SESSION_ID_MAX).optional(),
  branch: z.string().max(1_000).optional(),
});

/** `POST /context/handoffs/:id/pick`. */
export const handoffPickParamsSchema = z.object({
  id: entityId('Invalid handoff ID'),
});

export const handoffPickBodySchema = z.object({
  vendor: optionalLabel(100),
});
