// Staging-tier HTTP surface.
//
// All endpoints authenticate via MCP Bearer token. The MCP server's learning
// tools call here and already hold MCP-scoped JWTs.
//
// Learning endpoints (agent-driven recording + Recommendation queue):
//   POST   /v1/mcp-proxy/session-learnings/record - record_learning tool
//   POST   /v1/mcp-proxy/session-learnings/revoke - revoke_learning tool
//
// The seam and the record path (`authenticate`, `recordLearningAs`) are
// exported for an edition that adds another capture door.

import { isProviderAvailable } from '@harbor/ai';
import {
  AtomDomainClass,
  LearningKind,
  RecommendationStatus,
} from '@prisma/client';
import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';

import { KG_CONFLICT_MODEL } from '@/lib/constants/kg-models';
import { scrubAgentFraming } from '@/lib/kg/agent-context-tags';
import {
  normalizeLearningKind,
  RETIRED_PERSONAL_KIND,
} from '@/lib/kg/capture-kind';
import {
  allowPublic,
  DENY_PUBLIC,
  type McpProfile,
  profileFor,
  type PublicProfilePolicy,
} from '@/lib/mcp/mcp-profile';
import { prisma } from '@/lib/utils/db';
import { trackKgEvent } from '@/lib/utils/kg-telemetry';
import logger from '@/lib/utils/logger';
import { AppError } from '@/middleware/error-handler';
import { assertSpacesInWorkspace } from '@/services/context-scope-resolver';
import { editionPeople } from '@/services/edition-people';
import {
  captureLearning,
  captureLearningOrAsk,
  type AgentCheck,
  type AgentRelation,
  type CaptureLearningOutcome,
  type NeedsCheckOutcome,
} from '@/services/learning-capture.service';
import {
  keepPreference,
  linkPreferenceToSession,
  PERSONAL_PREFERENCE_MAX_CHARS,
  preferencesFullMessage,
  PREFERENCE_FROM_RESTRICTED_CLIENT_MESSAGE,
  PREFERENCE_TOO_LONG_MESSAGE,
  riskyPreferenceMessage,
} from '@/services/personal-preferences.service';
import { isSpecificPhrase } from '@/services/replaces-target';
import {
  disputeInsteadOfRevoke,
  storableDisputeClaim,
} from '@/services/revoke-dispute.service';
import { retireMemory, retireRule } from '@/services/rule-write.service';
import { serviceRegistry } from '@/services/service-registry';
import type {
  ConventionScope,
  OwnRuleMatch,
  StagedChunkRecord,
} from '@/services/staging.service';
import { withSpaceScopeNames } from '@/services/staging.service';

import { readCaptureEvidence } from '../lib/kg/capture-evidence';
import { holdSentence } from '../lib/kg/capture-policy';
import { modelTransportMasker } from '../lib/kg/model-transport-mask';

interface McpTokenClaims {
  sub: string;
  workspaceId: string;
  type: string;
  jti?: string;
  iat?: number;
  /** D-WM1 - the provider the profile resolves from. See `mcp-profile.ts`. */
  provider?: string;
}

export interface AuthedToken {
  workspaceId: string;
  userId: string;
  /** The token id, when the token carries one. The agent API keys its default
   *  capture session on it (`agent-api:<jti>:<day>`). */
  jti: string | null;
  /**
   * Which MCP surface the bearer gets (D-WM1). PUBLIC is a restricted client:
   * it may record, never revoke, so its `replaces` never retires a rule
   * unattended.
   */
  profile: McpProfile;
}

/**
 * Verify the forwarded MCP Bearer.
 *
 * This fronts the most expensive endpoint on the proxy: `session-learnings/record`
 * embeds every atom it writes and runs a classifier per capture.
 *
 * It is also the profile gate. Every route in this controller is registered
 * above `router.use(authMiddleware)` in `mcp-proxy.routes.ts`, so none of them
 * requires `x-mcp-secret`: a bearer alone reaches them, and the MCP server's
 * tool menu cannot stop that. `publicPolicy` therefore defaults to deny, so a
 * new endpoint is closed to restricted clients unless it passes an explicit
 * {@link allowPublic}.
 *
 * @param publicPolicy Restricted (PUBLIC-profile) reachability. Defaults to
 *   denying - pass `allowPublic(...)` and say why.
 */
export async function authenticate(
  req: Request,
  res: Response,
  publicPolicy: PublicProfilePolicy = DENY_PUBLIC
): Promise<AuthedToken | null> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ success: false, error: 'Missing Bearer token' });
    return null;
  }
  const token = authHeader.slice(7);
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    res
      .status(500)
      .json({ success: false, error: 'JWT_SECRET not configured' });
    return null;
  }

  let payload: McpTokenClaims;
  try {
    payload = jwt.verify(token, jwtSecret, {
      algorithms: ['HS256'],
    }) as McpTokenClaims;
  } catch {
    res.status(401).json({ success: false, error: 'Invalid or expired token' });
    return null;
  }
  if (payload.type !== 'mcp') {
    res.status(401).json({ success: false, error: 'Not an MCP token' });
    return null;
  }
  if (payload.jti) {
    const revoked = await serviceRegistry
      .getMcpSetupService()
      .isTokenRevoked(payload.jti);
    if (revoked) {
      res.status(401).json({ success: false, error: 'Token revoked' });
      return null;
    }
  }
  // D-WM1 - claim first (signed by us, free), connection row second, `PUBLIC`
  // for everything else. The row read fires only for tokens minted before the
  // claim existed; they live up to 365 days, so it stays.
  const profile: McpProfile =
    typeof payload.provider === 'string' && payload.provider
      ? profileFor(payload.provider)
      : payload.jti
        ? await serviceRegistry
            .getMcpSetupService()
            .resolveConnectionProfile(payload.jti)
        : 'PUBLIC';

  if (profile === 'PUBLIC' && publicPolicy.public === 'deny') {
    res.status(403).json({
      success: false,
      error: 'This endpoint is not available to this MCP client',
    });
    return null;
  }

  return {
    workspaceId: payload.workspaceId,
    userId: payload.sub,
    jti: payload.jti ?? null,
    profile,
  };
}

export function handleError(res: Response, label: string, err: unknown): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({ success: false, error: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  logger.error(`[staging] ${label} failed`, { error: message });
  res.status(500).json({ success: false, error: `Failed to ${label}` });
}

// ─────────────────────────────────────────────────────────────────────────────
// KG_WRITEBACK_V2 - session-learnings surface.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Off-the-wire kind, or null. Goes through `normalizeLearningKind` rather than
 * testing the enum directly so a `PREFERENCE` that reaches here (an agent
 * key's; a person's is kept privately first, see `keepPreferenceFor`) lands
 * as a CONVENTION instead of a 400.
 */
function readLearningKind(value: unknown): LearningKind | null {
  return normalizeLearningKind(value);
}

/**
 * The recorder's stated domain, off the wire.
 *
 * Reads the enum rather than a literal union so a value added to
 * `AtomDomainClass` is accepted the day the migration lands, not the day
 * somebody remembers this guard exists - the same shape as `isLearningKind`
 * directly above.
 */
function isAtomDomainClass(value: unknown): value is AtomDomainClass {
  return (
    typeof value === 'string' &&
    (Object.values(AtomDomainClass) as string[]).includes(value)
  );
}

/**
 * SHAPE only. Private on purpose - every caller goes through
 * {@link parseScopeInWorkspace}, because a scope that is well-formed and names
 * another tenant's Space is the failure this is about, and this function
 * cannot see it.
 */
function parseConventionScopeShape(value: unknown): ConventionScope {
  if (typeof value !== 'object' || value === null) {
    throw new AppError('scope must be an object', 400);
  }
  const obj = withSpaceScopeNames(value) as Record<string, unknown>;
  switch (obj.level) {
    case 'workspace':
      return { level: 'workspace' };
    case 'space':
      if (typeof obj.spaceId !== 'string' || !obj.spaceId) {
        throw new AppError('space scope requires spaceId', 400);
      }
      return { level: 'space', spaceId: obj.spaceId };
    default:
      throw new AppError('scope.level must be workspace|space', 400);
  }
}

/**
 * Shape + tenancy, in one call, so a scope cannot be parsed on this surface
 * without also being checked against the caller's workspace.
 *
 * The four endpoints below all write a scope somewhere: `record` files a new
 * capture, `/:id/scope` and `/:id` re-file an existing one, `/suggest` fans rows
 * out to `Recommendation` rows carrying `spaceId`. `record`'s check is
 * *also* made inside `captureLearning` - deliberately, not by accident: that
 * service has a second caller (the in-app agent) which never reaches this file,
 * so neither check can be deleted in favour of the other.
 */
async function parseScopeInWorkspace(
  value: unknown,
  workspaceId: string
): Promise<ConventionScope> {
  const scope = parseConventionScopeShape(value);
  await assertSpacesInWorkspace({
    workspaceId,
    spaceIds: [scope.level === 'space' ? scope.spaceId : null],
  });
  return scope;
}

/**
 * Resolve the identity to attribute a capture to. `auth.userId` is the token's
 * `sub`, trusted verbatim (see `authenticate`); a stale dev token minted
 * before a local DB reseed carries a `sub` with no User row.
 * Persisting that ghost id leaves the Inbox showing the internal `kg_writeback_v2`
 * fallback with a null originator (staged_memory_chunks.userId has no FK, and
 * recommendations.originatorId is ON DELETE SET NULL). A valid production token
 * always resolves, so the fallback below only fires in dev, attributing to the
 * workspace's canonical local identity.
 *
 * Never throws: a capture must not be blocked. If nothing resolves, keep the
 * token id.
 */
async function resolveRecorderUserId(
  tokenUserId: string,
  workspaceId: string
): Promise<string> {
  const exists = await prisma.user.findUnique({
    where: { id: tokenUserId },
    select: { id: true },
  });
  if (exists) return tokenUserId;

  logger.warn(
    '[staging] record_learning: token sub has no local User (stale dev token); resolving workspace identity',
    { tokenUserId, workspaceId }
  );
  // Mirror mcp-server resolveDevIdentity: the most-recently-active connection's
  // user, else the oldest person in the workspace. Validate the pick still exists.
  const connection = await prisma.mcpConnection.findFirst({
    where: { workspaceId, revokedAt: null },
    orderBy: [
      { lastActiveAt: { sort: 'desc', nulls: 'last' } },
      { createdAt: 'desc' },
    ],
    select: { userId: true },
  });
  if (connection?.userId) {
    const ok = await prisma.user.findUnique({
      where: { id: connection.userId },
      select: { id: true },
    });
    if (ok) return connection.userId;
  }
  const [oldest] = await editionPeople().people([workspaceId], undefined, {
    oldestFirst: true,
    take: 1,
  });
  if (oldest?.userId) return oldest.userId;

  return tokenUserId;
}

/** A date phrase such as "end of Q3" or "next Thursday": a phrase, not prose. */
export const UNTIL_MAX_CHARS = 80;

/** An id or a few words of the rule; the MCP schema's own ceiling. */
const REPLACES_MAX_CHARS = 200;

/** The same ceiling for revoke's phrase (`revoke-learning.ts`). */
const CONTENT_MATCH_MAX_CHARS = 200;

export const RECORD_PUBLIC_POLICY = allowPublic(
  'Capture is the point of the PUBLIC surface. The write lands STAGED behind ' +
    '/context/review, never straight into the graph, so a person capturing ' +
    '"we decided X" from a restricted client is this surface working as intended.'
);

/** A capture, validated off the wire by whichever door it came through. */
export interface RecordLearningInput {
  readonly sessionId: string;
  readonly kind: LearningKind;
  readonly content: string;
  readonly domain?: AtomDomainClass;
  /** Raw: `readCaptureEvidence` validates it at the point it always has. */
  readonly evidence?: unknown;
  readonly spaceId?: string;
  /** Raw: `parseScopeInWorkspace` checks shape AND tenancy together. */
  readonly scope?: unknown;
  readonly autoPost?: boolean;
  readonly originUrl?: string;
  /** The recorder's end date, raw; `captureLearning` resolves it. */
  readonly until?: string;
  /** #38b: the live rule this corrects; `captureLearning` resolves it. */
  readonly replaces?: string;
  /** The caller is an agent a `needs_check` reply can ask. */
  readonly agentCanCheck?: boolean;
  /** Its answers to that reply, already validated. */
  readonly checked?: ReadonlyArray<AgentCheck>;
}

/**
 * The record path after authentication: attribute, authorize, capture. Both
 * doors call it, so the agent API cannot drift from `record_learning` on the
 * one check that matters (`knowledge.capture`).
 */
export async function recordLearningAs(
  auth: AuthedToken,
  input: RecordLearningInput
): Promise<CaptureLearningOutcome | NeedsCheckOutcome> {
  // Attribute to a real user. `auth.userId` is the token `sub`; a stale dev
  // token (minted before a local reseed) can name a user that does not exist,
  // which leaves the Inbox showing "kg_writeback_v2". Resolve a valid identity
  // so the capture and its originator are never a ghost.
  const recorderUserId = await resolveRecorderUserId(
    auth.userId,
    auth.workspaceId
  );

  const parsedScope =
    input.scope !== undefined && input.scope !== null
      ? await parseScopeInWorkspace(input.scope, auth.workspaceId)
      : undefined;

  // Recording lives in `services/learning-capture.service.ts#captureLearning`,
  // which the in-app agent's `record_learning` tool also uses. Dedupe,
  // emergence, the contradiction gate, auto-insert and scope resolution are all
  // in there; calling `StagingService.recordLearning` directly would skip every
  // one of them. This file is HTTP: authenticate, validate, shape.
  // Only an agent the reply can ask gets a `needs_check`, and only with no AI
  // key for the conflict check: with one, the model judges and nothing asks.
  // The agent API runs headless and takes the lexical check.
  const capture =
    input.agentCanCheck && !isProviderAvailable(KG_CONFLICT_MODEL.provider)
      ? captureLearningOrAsk
      : captureLearning;
  const outcome = await capture({
    workspaceId: auth.workspaceId,
    userId: recorderUserId,
    sessionId: input.sessionId,
    kind: input.kind,
    content: input.content,
    domain: input.domain,
    evidence: readCaptureEvidence(input.evidence),
    spaceId: input.spaceId,
    scope: parsedScope,
    autoPost: input.autoPost,
    // No MCP client has a review sidebar, so a capture fans out to /review.
    hasSidebar: false,
    originUrl: input.originUrl,
    until: input.until,
    replaces: input.replaces,
    checked: input.checked,
    restrictedClient: auth.profile === 'PUBLIC',
  });
  return outcome;
}

/**
 * A person's PREFERENCE, kept in their private table and never reviewed
 * (call 2). It comes back at the start of their
 * own sessions and nobody else's; see `personal-preferences.service.ts`.
 *
 * `knowledge.read`, not `knowledge.capture`: the capture gate exists so a
 * viewer cannot fill a review queue that is not theirs, and a private preference
 * fills no queue. What the check still buys is access, read off
 * `WorkspaceMember` rather than trusted from the token.
 *
 * `sessionId` is the key the save came under, the same one a staged capture
 * keeps as its `sourceSessionId`. The preference is linked to it so the chat
 * that session is can show it with an Undo.
 */
async function keepPreferenceFor(
  auth: AuthedToken,
  sessionId: string,
  content: unknown,
  res: Response
): Promise<void> {
  if (typeof content !== 'string' || !content.trim()) {
    throw new AppError('content must be a non-empty string', 400);
  }
  // Security: a restricted client's `replaces` is refused. A preference
  // has no person to review it, so the save is refused instead.
  if (auth.profile === 'PUBLIC') {
    throw new AppError(PREFERENCE_FROM_RESTRICTED_CLIENT_MESSAGE, 403);
  }
  // The cheap refusal, before any read. `keepPreference` checks again on the
  // text it stores, which redaction can make longer.
  if (content.trim().length > PERSONAL_PREFERENCE_MAX_CHARS) {
    throw new AppError(PREFERENCE_TOO_LONG_MESSAGE, 400);
  }
  const userId = await resolveRecorderUserId(auth.userId, auth.workspaceId);
  const outcome = await keepPreference(
    { workspaceId: auth.workspaceId, userId },
    content
  );
  if (outcome.status === 'too_long') {
    throw new AppError(PREFERENCE_TOO_LONG_MESSAGE, 400);
  }
  if (outcome.status === 'risky') {
    throw new AppError(riskyPreferenceMessage(outcome.reason), 422);
  }
  if (outcome.status === 'full') {
    res.status(409).json({
      success: false,
      code: 'PREFERENCES_FULL',
      error: preferencesFullMessage(outcome.max),
    });
    return;
  }
  // The preference is kept either way: a link that did not save only means
  // the chat cannot show it, so the agent is not told the save failed.
  await linkPreferenceToSession(
    { workspaceId: auth.workspaceId, userId },
    outcome.preference.id,
    sessionId
  ).catch((err: unknown) => {
    logger.warn('[staging] could not link a preference to its session', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  res.json({
    success: true,
    preference: { id: outcome.preference.id },
    ...(outcome.status === 'already_kept' && { alreadyKept: true }),
  });
}

/** What the agent is told in place of a live rule the mask could not cover. */
const UNSHOWN_RULE = '(the live rule could not be shown)';

export const recordLearningProxy = async (
  req: Request,
  res: Response
): Promise<void> => {
  const auth = await authenticate(req, res, RECORD_PUBLIC_POLICY);
  if (!auth) return;
  try {
    const {
      sessionId,
      kind,
      content,
      domain: rawDomain,
      evidence,
      spaceId,
      scope: rawScope,
      autoPost: rawAutoPost,
      originUrl: rawOriginUrl,
      until: rawUntil,
      replaces: rawReplaces,
      checked: rawChecked,
    } = (req.body ?? {}) as {
      sessionId?: unknown;
      kind?: unknown;
      content?: unknown;
      domain?: unknown;
      evidence?: unknown;
      spaceId?: unknown;
      scope?: unknown;
      autoPost?: unknown;
      originUrl?: unknown;
      until?: unknown;
      replaces?: unknown;
      checked?: unknown;
    };
    const originUrl =
      typeof rawOriginUrl === 'string' && rawOriginUrl.trim().length > 0
        ? rawOriginUrl.trim()
        : undefined;
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new AppError('sessionId required', 400);
    }
    // A person's preference is theirs alone.
    if (kind === RETIRED_PERSONAL_KIND) {
      await keepPreferenceFor(auth, sessionId, content, res);
      return;
    }
    const learningKind = readLearningKind(kind);
    if (!learningKind) {
      throw new AppError('kind must be CONVENTION|PATTERN|GOTCHA|FACT', 400);
    }
    if (typeof content !== 'string' || !content.trim()) {
      throw new AppError('content must be a non-empty string', 400);
    }
    if (
      spaceId !== undefined &&
      spaceId !== null &&
      typeof spaceId !== 'string'
    ) {
      throw new AppError('spaceId must be a string when provided', 400);
    }
    if (rawAutoPost !== undefined && typeof rawAutoPost !== 'boolean') {
      throw new AppError('autoPost must be a boolean when provided', 400);
    }
    // The recorder's own classification. REJECTED rather than
    // coerced when it is not one of the two values: a capture path that
    // silently downgrades a bad `domain` to null would make a client bug
    // indistinguishable from an honest "I don't know", and telling those two
    // apart is the entire point of the column.
    if (
      rawDomain !== undefined &&
      rawDomain !== null &&
      !isAtomDomainClass(rawDomain)
    ) {
      throw new AppError(
        'domain must be ENGINEERING|NON_ENGINEERING when provided',
        400
      );
    }
    const domain = isAtomDomainClass(rawDomain) ? rawDomain : undefined;
    // Shape only here; whether it names a future day is
    // `captureLearning`'s call, so the agent API cannot disagree with this door.
    if (
      rawUntil !== undefined &&
      rawUntil !== null &&
      (typeof rawUntil !== 'string' ||
        !rawUntil.trim() ||
        rawUntil.length > UNTIL_MAX_CHARS)
    ) {
      throw new AppError(
        `until must be a non-empty string of at most ${UNTIL_MAX_CHARS} characters when provided`,
        400
      );
    }
    // #38b: shape only; which rule it names is `captureLearning`'s call.
    if (
      rawReplaces !== undefined &&
      rawReplaces !== null &&
      (typeof rawReplaces !== 'string' ||
        !rawReplaces.trim() ||
        rawReplaces.length > REPLACES_MAX_CHARS)
    ) {
      throw new AppError(
        `replaces must be a rule's id or a few words of it, at most ${REPLACES_MAX_CHARS} characters, when provided`,
        400
      );
    }
    const result = await recordLearningAs(auth, {
      sessionId,
      kind: learningKind,
      content,
      domain,
      evidence,
      spaceId: typeof spaceId === 'string' ? spaceId : undefined,
      scope: rawScope,
      autoPost: typeof rawAutoPost === 'boolean' ? rawAutoPost : undefined,
      originUrl,
      until: typeof rawUntil === 'string' ? rawUntil.trim() : undefined,
      replaces:
        typeof rawReplaces === 'string' ? rawReplaces.trim() : undefined,
      // This door is an agent the reply can ask (no AI key: `needs_check`).
      agentCanCheck: true,
      checked: readAgentChecks(rawChecked),
    });

    if (result.status === 'reinforced') {
      res.json({ success: true, reinforced: true, atomId: result.atomId });
      return;
    }
    // No AI key: nothing saved yet, and the agent is asked about the rules
    // beside it. Their bodies may be a different author's words on the way to a model,
    // so they are masked and scrubbed like any rule this router serves, and
    // with no mask there is nothing safe to quote, so the call fails rather
    // than pass names through (nothing was saved, so a retry costs nothing).
    if (result.status === 'needs_check') {
      const masker = await modelTransportMasker(auth.workspaceId);
      res.json({
        success: true,
        needsCheck: true,
        neighbours: result.neighbours.map((n) => ({
          id: n.id,
          body: masker.text(scrubAgentFraming(n.body)),
        })),
      });
      return;
    }
    // A reviewer already said no to this exact body. `success` is
    // true because the call did what it should: nothing. The tool renders the
    // reason instead of a `#ref` that does not exist.
    if (result.status === 'dismissed_before') {
      res.json({
        success: true,
        dismissedBefore: true,
        recommendationId: result.recommendationId,
        dismissedAt: result.dismissedAt,
      });
      return;
    }
    // The live rule a hold or a replacement quotes back is LOADED,
    // possibly a different author's words on their way to this agent's model, so it is masked
    // like every other rule this router serves. The rest echoes the caller.
    // A failed mask costs the quote, never the capture: the masker throws
    // rather than pass names through, and the learning is already recorded by
    // now. A 500 would tell the agent it failed, and it would record it again.
    const held = result.heldByContradiction;
    const replaced = result.replacedByCorrection;
    let quote: (body: string) => string = () => UNSHOWN_RULE;
    if (held || replaced) {
      try {
        const masker = await modelTransportMasker(auth.workspaceId);
        // #155, #158: and scrubbed, as every rule body served to a model is.
        quote = (body) => masker.text(scrubAgentFraming(body));
      } catch (error: unknown) {
        logger.warn('[record] could not mask the quoted rule; withheld it', {
          workspaceId: auth.workspaceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    res.json({
      success: true,
      chunk: result.chunk,
      ...(result.autoPromoted && {
        autoPromoted: true,
        conventionId: result.conventionId,
      }),
      // Why it waits, as the row stores it, and the
      // sentence the agent tells its user (the MCP tool prints it).
      ...(!result.autoPromoted &&
        result.holdReason && {
          holdReason: result.holdReason,
          heldBecause: holdSentence(result.holdReason),
        }),
      ...(held && {
        heldByContradiction: {
          ...held,
          incumbentBody: quote(held.incumbentBody),
        },
      }),
      ...(replaced && {
        replacedByCorrection: {
          ...replaced,
          incumbentBody: quote(replaced.incumbentBody),
          ...(replaced.keptBody !== undefined && {
            keptBody: quote(replaced.keptBody),
          }),
        },
      }),
      // `replaces` matched no rule, or several, so nothing was superseded.
      ...(result.replacesUnmatched && {
        replacesUnmatched: result.replacesUnmatched,
      }),
    });
  } catch (err) {
    handleError(res, 'record learning', err);
  }
};

const AGENT_RELATIONS: ReadonlySet<string> = new Set<AgentRelation>([
  'same',
  'narrower',
  'new',
  'reverses',
]);
/** More answers than the gate ever asks about is a malformed call. */
const AGENT_CHECKS_MAX = 5;

/**
 * `checked`, the agent's answers to a `needs_check` reply: an array of
 * `{ against, relation }`. Shape only, refused rather than coerced, so a
 * client bug never reads as an answer.
 */
function readAgentChecks(raw: unknown): AgentCheck[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > AGENT_CHECKS_MAX) {
    throw new AppError(
      `checked must be a list of at most ${AGENT_CHECKS_MAX} answers when provided`,
      400
    );
  }
  return raw.map((item: unknown) => {
    const answer = (item ?? {}) as { against?: unknown; relation?: unknown };
    if (
      typeof answer.against !== 'string' ||
      !answer.against.trim() ||
      answer.against.length > REPLACES_MAX_CHARS ||
      typeof answer.relation !== 'string' ||
      !AGENT_RELATIONS.has(answer.relation)
    ) {
      throw new AppError(
        'each checked answer needs against (a rule id) and relation (same, narrower, new or reverses)',
        400
      );
    }
    return {
      against: answer.against.trim(),
      relation: answer.relation as AgentRelation,
    };
  });
}

/**
 * How much of a rule a revoke reply quotes: enough to tell which one it is.
 * Week-one review: the list handed back a hand-written rule's whole
 * current body, however long an editor had made it.
 */
const QUOTED_RULE_CHARS = 120;

/** A rule's text on one line, cut to {@link QUOTED_RULE_CHARS}. */
function quoteRule(body: string): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length > QUOTED_RULE_CHARS
    ? `${flat.slice(0, QUOTED_RULE_CHARS).trimEnd()}…`
    : flat;
}

/** One of several own rules a revoke matched, in the shape the tool lists. */
function ownRuleRow(match: OwnRuleMatch): {
  id: string;
  shortId: string | null;
  kind: string | null;
  content: string;
} {
  return match.kind === 'capture'
    ? {
        id: match.chunk.id,
        shortId: match.chunk.shortId,
        kind: match.chunk.kind,
        content: quoteRule(match.chunk.content),
      }
    : {
        id: match.id,
        shortId: null,
        kind: match.entityType,
        content: quoteRule(match.body),
      };
}

export const revokeLearningProxy = async (
  req: Request,
  res: Response
): Promise<void> => {
  const auth = await authenticate(req, res);
  if (!auth) return;
  try {
    const { sessionId, id, contentMatch, reason } = (req.body ?? {}) as {
      sessionId?: unknown;
      id?: unknown;
      contentMatch?: unknown;
      reason?: unknown;
    };
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new AppError('sessionId required', 400);
    }
    if (id !== undefined && typeof id !== 'string') {
      throw new AppError('id must be a string when provided', 400);
    }
    if (contentMatch !== undefined && typeof contentMatch !== 'string') {
      throw new AppError('contentMatch must be a string when provided', 400);
    }
    // The MCP schema's ceiling, held here too, since a bearer
    // can call this route directly and the phrase is searched across rules.
    if (
      typeof contentMatch === 'string' &&
      contentMatch.length > CONTENT_MATCH_MAX_CHARS
    ) {
      throw new AppError(
        `contentMatch is ${contentMatch.length} characters, over the ${CONTENT_MATCH_MAX_CHARS} allowed; pass a few words of the rule instead`,
        400
      );
    }
    if (!id && !contentMatch) {
      throw new AppError('id or contentMatch required', 400);
    }
    if (reason !== undefined && typeof reason !== 'string') {
      throw new AppError('reason must be a string when provided', 400);
    }
    // What is true instead. When this session may not
    // retire the rule, it is disputed with these words rather than refused.
    const disputeClaim =
      typeof reason === 'string' ? storableDisputeClaim(reason) : '';

    // Security: the row is found
    // among the caller's OWN rows in that session, by either path, before
    // anything is checked or changed. Matching on the session id alone made
    // a session id alone a handle on whoever's captures it held.
    const staging = serviceRegistry.getStagingService();
    // Week-one review: the record reply prints `#lrn_a3f1`, and an agent
    // passes it back as printed.
    const byId =
      typeof id === 'string' && id.trim()
        ? id.trim().replace(/^#/, '')
        : undefined;
    const byText = typeof contentMatch === 'string' ? contentMatch : undefined;
    const found = await staging.findRevocationTarget({
      workspaceId: auth.workspaceId,
      sessionId,
      userId: auth.userId,
      id: byId,
      contentMatch: byText,
    });
    // #38a: a miss in this session is not a miss. After a resume or a
    // compaction the session id is new, so the caller's own rules are looked
    // for in every session, and only theirs.
    let target: StagedChunkRecord;
    let crossSession = false;
    if ('refusal' in found) {
      if (found.refusal.error !== 'not_found') {
        res.json({ success: false, ...found.refusal });
        return;
      }
      // Week-one review: across every session a short phrase reaches
      // every old rule that says it, and one hit was a silent retirement. So
      // it is refused, with this session's own rows to pick an id from. This
      // session's own search above keeps taking any phrase.
      if (!byId && !isSpecificPhrase(byText ?? '')) {
        res.json({
          success: false,
          ...found.refusal,
          error: 'phrase_too_short',
        });
        return;
      }
      const own = await staging.findOwnRules({
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        id: byId,
        contentMatch: byText,
      });
      if (own.length !== 1) {
        res.json({
          success: false,
          ...(own.length === 0
            ? { ...found.refusal, searchedAllSessions: true }
            : {
                ok: false,
                error: 'ambiguous',
                candidates: own.map(ownRuleRow),
              }),
        });
        return;
      }
      const [match] = own;
      if (match.kind === 'written') {
        // No capture behind it, so it is retired the way the Knowledge page
        // retires it, with that page's own check.
        const actor = { workspaceId: auth.workspaceId, userId: auth.userId };
        try {
          if (match.entityType === 'FACT') {
            await retireMemory(actor, match.id);
          } else {
            await retireRule(actor, match.id, null);
          }
        } catch (denied) {
          if (!(denied instanceof AppError && denied.statusCode === 403)) {
            throw denied;
          }
          // Week-one review: no capture is behind it, so there is nothing
          // a `reason` could dispute; say so, rather than the dispute hint.
          res.status(403).json({
            success: false,
            error: denied.message,
            written: true,
            id: match.id,
            content: quoteRule(match.body),
          });
          return;
        }
        res.json({
          success: true,
          ok: true,
          id: match.id,
          // Which rule it took, so a wrong match is seen and restored.
          content: quoteRule(match.body),
          retired: true,
          crossSession: true,
          ...(!byId && { contentMatched: true }),
        });
        return;
      }
      target = match.chunk;
      crossSession = true;
    } else {
      target = found.target;
    }

    // If the target staged chunk has already been promoted to a Recommendation,
    // revocation cascades into the recommendation lifecycle (dismiss), and the
    // recommendation's scope is a workspace-visible artifact. Require manage rights on
    // that scope. Pure-staged chunks (no promotion yet) stay session-bounded:
    // the recorder may withdraw their own draft.
    //
    // The check applies on both lookup paths, including `contentMatch`: a
    // proposal is not the recorder's alone, because emergence and dedupe point
    // more than one person's captures at it. An auto-inserted rule is served
    // workspace-wide, so there is no author-only bypass for it either; see
    // `staging.service.ts` (`isAutoInsertedSelfPreference`).
    //
    // `publishVerified` is true only once the edition's permission check has passed for this row's
    // scope, so the service can tear down an auto-inserted atom on the strength
    // of a permission that was actually checked.
    //
    // Two cases an author may undo without that permission: a pending proposal
    // only the caller stands behind (`publishVerified` stays false), and a live
    // rule only the caller stands behind that nobody reviewed. Ownership is
    // composed with the permission here, and the
    // service decides it (`authorUndo`): a second author behind it too, or a
    // reviewer's approval, keeps the 403.
    let publishVerified = false;
    if (target.recommendationId) {
      const rec = await serviceRegistry
        .getRecommendationService()
        .getById(target.recommendationId, auth.workspaceId)
        .catch(() => null);
      const soleAuthor =
        rec?.status === RecommendationStatus.PENDING &&
        (await staging.isSoleAuthorOfPendingProposal({
          workspaceId: auth.workspaceId,
          recommendationId: target.recommendationId,
          userId: auth.userId,
        }));
      if (rec && !soleAuthor) {
        publishVerified = true;
      }
    }

    // By the resolved row's own id, so the row checked above is the row changed,
    // in the session that recorded it (#38a: not always this one).
    const result = await staging.revokeLearning({
      workspaceId: auth.workspaceId,
      sessionId: crossSession ? target.sourceSessionId : sessionId,
      userId: auth.userId,
      id: target.id,
      publishVerified,
      authorUndo: false,
    });
    // 3f: a reviewer's approval is not this session's to undo either.
    if (
      !result.ok &&
      result.error === 'already_promoted' &&
      result.recommendationId &&
      disputeClaim
    ) {
      const disputed = await disputeInsteadOfRevoke(prisma, {
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        sessionId,
        recommendationId: result.recommendationId,
        claim: disputeClaim,
      });
      if (disputed) {
        res.json(disputed);
        return;
      }
    }
    // #38a: not theirs alone to take back, so the refusal they were given.
    if (result.ok) {
      trackKgEvent('kg_staging_discarded', {
        workspaceId: auth.workspaceId,
        chunkId: result.id ?? 'unknown',
        mode: 'revoked',
      });
    }
    const contentMatched = result.ok && !result.alreadyRevoked && !byId;
    res.json({
      success: result.ok,
      ...result,
      // Which learning it took, so a wrong match is seen.
      ...(result.ok ? { content: quoteRule(target.content) } : {}),
      ...(contentMatched ? { contentMatched: true } : {}),
      ...(result.ok && crossSession ? { crossSession: true } : {}),
    });
  } catch (err) {
    handleError(res, 'revoke learning', err);
  }
};
