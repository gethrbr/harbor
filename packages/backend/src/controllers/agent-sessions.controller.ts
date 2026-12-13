// The session row: what an agent's hooks report while it runs.
//
//   POST /context/agent/sessions/events  one hook event, upserts the row
//
// The helpers below are exported for an edition that reads the rows back.

import { ConventionStatus, LearningKind } from '@prisma/client';
import type { Request, Response } from 'express';
import { z } from 'zod';

import { visibleSpaceIds, visibleScopeArms } from '@/lib/authz/knowledge-scope';
import { scrubAgentFraming } from '@/lib/kg/agent-context-tags';
import { modelTransportMasker } from '@/lib/kg/model-transport-mask';
import {
  rememberStatedLines,
  STATED_HASH_RE,
  STATED_HASHES_MAX,
} from '@/lib/kg/stated-by';
import {
  AGENT_SESSION_EVENTS,
  AGENT_SESSION_IDLE_MS,
  agentSessionState,
} from '@/lib/mcp/agent-sessions';
import { prisma } from '@/lib/utils/db';
import { displayName } from '@/lib/utils/display-name';
import logger from '@/lib/utils/logger';
import {
  resolveMcpProxyIdentity,
  type VerifiedMcpProxyIdentity,
} from '@/middleware/mcp-proxy-identity';
import { RULES_IMPORT_SESSION_PREFIX } from '@/services/capture-origin';
import { serviceRegistry } from '@/services/service-registry';
import { normalizeOriginUrl } from '@/utils/origin-url';

export const vendorSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_-]{1,40}$/);
export const sessionIdSchema = z.string().trim().min(1).max(120);

const sessionEventBodySchema = z.object({
  vendor: vendorSchema,
  sessionId: sessionIdSchema,
  event: z.enum(AGENT_SESSION_EVENTS),
  repo: z.string().trim().min(1).max(300).optional(),
  branch: z.string().trim().min(1).max(200).optional(),
  // Counted on the machine since its last post: PreToolUse posts at most once
  // a minute, so a count rides along instead of one request per tool call.
  toolCalls: z.number().int().min(0).max(10_000).default(0),
  blocked: z.number().int().min(0).max(10_000).default(0),
  reason: z.string().trim().min(1).max(60).optional(),
  // Door 7: the `rulesAt` this session's last answer carried, kept on the
  // machine. The cursor lives there rather than in a column, so "each rule
  // sent once" needs no migration and no write on a read.
  rulesSince: z.string().datetime().optional(),
  // "Where you left off": on a chat's first prompt, when the person's last
  // chats in this repo were seen on the machine. The answer's `learned` names
  // the rules that went live on the repo since then (`learnedSinceFloor`).
  leftOffSince: z.string().datetime().optional(),
  // Fingerprints of the lines this prompt's rule note quoted, or of a save
  // call's quote after a pick, never the words: what lets a capture's
  // `statedBy` keep the person's weight (`stated-by.ts`).
  statedHashes: z
    .array(z.string().regex(STATED_HASH_RE))
    .max(STATED_HASHES_MAX)
    .optional(),
});

/**
 * What an agent is told about other sessions is model-bound, and a branch or a
 * repo path is exactly the kind of string that carries a person's name.
 */
export const SESSION_TEXT_FIELDS = ['repo', 'branch'] as const;

// A `type`, not an `interface`: the masker's `rows` takes records, and only a
// type alias is assignable to `Record<string, unknown>`.
type AgentSessionRow = {
  id: string;
  vendor: string;
  sessionId: string;
  repo: string | null;
  branch: string | null;
  lastEvent: string;
  prompts: number;
  toolCalls: number;
  blocked: number;
  startedAt: Date;
  lastSeenAt: Date;
  stoppedAt: Date | null;
  endedAt: Date | null;
  endReason: string | null;
};

/**
 * A session row as a client reads it.
 */
export function sessionView(
  row: AgentSessionRow,
  now: Date
): AgentSessionRow & { state: string } {
  return {
    id: row.id,
    vendor: row.vendor,
    sessionId: row.sessionId,
    repo: row.repo,
    branch: row.branch,
    lastEvent: row.lastEvent,
    prompts: row.prompts,
    toolCalls: row.toolCalls,
    blocked: row.blocked,
    startedAt: row.startedAt,
    lastSeenAt: row.lastSeenAt,
    stoppedAt: row.stoppedAt,
    endedAt: row.endedAt,
    endReason: row.endReason,
    state: agentSessionState(row, now),
  };
}

/**
 * LOCAL tokens only, as `GET /context/guardrails`: a client that
 * runs no hooks has no session to report.
 */
export async function agentIdentity(
  req: Request,
  res: Response
): Promise<VerifiedMcpProxyIdentity | null> {
  const identity = await resolveMcpProxyIdentity(req, res);
  if (!identity) return null;
  if (identity.profile !== 'LOCAL') {
    res.status(403).json({
      success: false,
      error: 'This endpoint is not available to this MCP client',
    });
    return null;
  }
  return identity;
}

export function badRequest(res: Response, error: z.ZodError): void {
  res.status(400).json({
    success: false,
    error: 'Invalid body',
    details: error.flatten(),
  });
}

/** A rule this session was served, and the one that replaced it. */
type ReplacedRuleNotice = {
  oldRule: string | null;
  newRule: string | null;
  /**
   * Security: an agent recorded the new rule and nobody has reviewed it, so the
   * hook says so instead of only "follow the new one".
   */
  newRuleUnreviewed: boolean;
};

/** Both are rule bodies on their way to the agent's model. */
const REPLACED_TEXT_FIELDS = ['oldRule', 'newRule'] as const;

/**
 * The rules this session was served that have since been replaced,
 * unseen, for its owner only. Answered on the two events the prompt hook
 * posts, because that hook is the one that prints them: a receipt read on a
 * tool call's heartbeat would be stamped seen and never shown.
 *
 * Masked before the read stamps them. The masker fails closed, and a
 * failure after the stamp would lose the receipts for good; before it, they
 * stay unseen for the next prompt. The common case, nothing replaced, costs
 * one indexed lookup.
 */
async function readReplacedRules(
  identity: VerifiedMcpProxyIdentity,
  sessionId: string
): Promise<ReplacedRuleNotice[]> {
  const { workspaceId, userId } = identity;
  const pending = await prisma.sessionContextCorrection.findFirst({
    where: { workspaceId, sessionId, seenAt: null },
    select: { id: true },
  });
  if (!pending) return [];
  const masker = await modelTransportMasker(workspaceId);
  const corrections = await serviceRegistry
    .getRecommendationService()
    .readSessionContextCorrections({
      workspaceId,
      sessionId,
      ownerUserId: userId,
    });
  const notices: ReplacedRuleNotice[] = corrections
    .filter((c) => c.supersededBody !== null || c.winnerBody !== null)
    .map((c) => ({
      // #155, #158: as every other rule body on its way to a model.
      oldRule: c.supersededBody && scrubAgentFraming(c.supersededBody),
      newRule: c.winnerBody && scrubAgentFraming(c.winnerBody),
      newRuleUnreviewed: c.winnerUnreviewed,
    }));
  return masker.rows(notices, REPLACED_TEXT_FIELDS);
}

/**
 * Door 7: a rule put live on
 * this repo since the session's last prompt. `rule` is on its way to the
 * agent's model and is masked; `author` is for the person's one-line notice
 * only, and the hook never puts it in the agent's block.
 */
type NewRuleNotice = {
  rule: string;
  author: string;
  at: Date;
};

const NEW_RULE_TEXT_FIELDS = ['rule'] as const;

/** More than the hook lists (five), so the count in its one-line burst is true up to here. */
const NEW_RULES_READ_MAX = 20;

/**
 * How many live rules are read before the ones that are not news are dropped:
 * one approved import can put dozens live at once, and they must not use up
 * the 20 a rule someone just said would be told in.
 */
const NEW_RULES_SCAN_MAX = 200;

/**
 * How far back a cursor may reach. A session resumed days later is told what
 * landed in the last day; recall serves the rest when it is relevant.
 */
const NEW_RULES_WINDOW_MS = 24 * 60 * 60 * 1000;

/** How far back "learned since you left off" reaches: the same week the hook's brief covers. */
export const LEARNED_SINCE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Where "learned since you left off" starts: the hook's `leftOffSince` (the
 * oldest chat its brief names), never further back than a week, nor later than
 * now. Null when the hook sent none or sent nonsense.
 */
export function learnedSinceFloor(
  leftOffSince: string | undefined,
  now: Date
): Date | null {
  if (!leftOffSince) return null;
  const at = Date.parse(leftOffSince);
  if (Number.isNaN(at)) return null;
  const floor = Math.max(at, now.getTime() - LEARNED_SINCE_WINDOW_MS);
  return floor >= now.getTime() ? null : new Date(floor);
}

/**
 * Door 7: the conventions that went live on this session's repo since its
 * last prompt, oldest first.
 *
 * Only a rule a person stands behind: live, a CONVENTION, and not
 * provisional, which is a rule a person stated to their agent or a person
 * approved. An agent's own conclusion stays provisional and is not pushed
 * into every live session on the repo; recall serves it when it is relevant.
 *
 * The session's own rules are left out where the link can be told: the
 * capture's chunk names this session as its source, or the session-end bridge
 * stamped it. The MCP transport's session id is not always the vendor's, so a
 * session can be told of its own rule once; that costs one line, and guessing
 * by author would cost every other session the same person runs.
 *
 * A rule imported from the repo's own CLAUDE.md or AGENTS.md is left out
 * (`harbor init`'s import, approved in /review): every agent on the repo already
 * reads that file, so telling it again is a repeat.
 *
 * Only the Spaces the session's owner can read. A rule filed in a Space they are not in is not pushed
 * to their agent, nor its author named to them.
 */
async function readNewRules(
  reader: { workspaceId: string; userId: string },
  session: { sessionId: string; startedAt: Date; repo: string | null },
  rulesSince: string | undefined,
  now: Date,
  /** Read from here instead of the session's start (`learnedSinceFloor`). */
  from: Date | null = null
): Promise<NewRuleNotice[]> {
  if (!session.repo) return [];
  const originRepoUrl = normalizeOriginUrl(session.repo);
  if (originRepoUrl === '') return [];
  const floor =
    from !== null
      ? from.getTime()
      : Math.max(
          session.startedAt.getTime(),
          now.getTime() - NEW_RULES_WINDOW_MS
        );
  const cursor = rulesSince ? Date.parse(rulesSince) : Number.NaN;
  const since = new Date(
    Number.isNaN(cursor) ? floor : Math.max(floor, cursor)
  );
  const { workspaceId } = reader;
  const readableSpaceIds = await visibleSpaceIds(reader.userId, workspaceId);

  const rules = await prisma.convention.findMany({
    where: {
      workspaceId,
      status: ConventionStatus.ACTIVE,
      kind: LearningKind.CONVENTION,
      autoProvisional: false,
      originRepoUrl,
      createdAt: { gt: since, lte: now },
      OR: visibleScopeArms(readableSpaceIds, { multiTarget: true }),
    },
    orderBy: { createdAt: 'asc' },
    take: NEW_RULES_SCAN_MAX,
    select: {
      body: true,
      createdAt: true,
      recommendationId: true,
      createdBy: { select: { name: true, email: true } },
      recommendation: {
        select: { originator: { select: { name: true, email: true } } },
      },
    },
  });
  if (rules.length === 0) return [];

  const recommendationIds = rules
    .map((rule) => rule.recommendationId)
    .filter((id): id is string => id !== null);
  // Not news to this session: its own captures, and the repo's own rule files.
  const known =
    recommendationIds.length === 0
      ? []
      : await prisma.stagedMemoryChunk.findMany({
          where: {
            workspaceId,
            recommendationId: { in: recommendationIds },
            OR: [
              { sourceSessionId: session.sessionId },
              { agentSessionId: session.sessionId },
              { sourceSessionId: { startsWith: RULES_IMPORT_SESSION_PREFIX } },
            ],
          },
          select: { recommendationId: true },
        });
  const knownIds = new Set(known.map((chunk) => chunk.recommendationId));

  const notices: NewRuleNotice[] = rules
    .filter(
      (rule) =>
        rule.recommendationId === null || !knownIds.has(rule.recommendationId)
    )
    .slice(0, NEW_RULES_READ_MAX)
    .map((rule) => ({
      rule: scrubAgentFraming(rule.body),
      // Who put it there: the person whose session captured it, else whoever
      // wrote it in by hand. Never the approver standing in for an author.
      // A line the hook prints as is, so composed here (`display-name.ts`).
      author: displayName(rule.recommendation?.originator ?? rule.createdBy),
      at: rule.createdAt,
    }));
  if (notices.length === 0) return [];
  const masker = await modelTransportMasker(workspaceId);
  return masker.rows(notices, NEW_RULE_TEXT_FIELDS);
}

export function failed(res: Response, what: string, error: unknown): void {
  logger.error(`[agent-sessions] ${what} failed`, {
    error: error instanceof Error ? error.message : String(error),
  });
  res.status(500).json({ success: false, error: `Failed to ${what}` });
}

/**
 * `POST /context/agent/sessions/events` - one hook event. SessionStart makes
 * the row if the first event lost a race; every event moves "last seen".
 *
 * At a session's start (SessionStart, or its first prompt) the answer names
 * the other sessions live, idle, waiting or held on the same repo, so the agent
 * starting work can be told who else is there.
 *
 * On every prompt it also carries `replaced`: rules this session was served
 * that a settled conflict has since replaced.
 *
 * And `newRules`: conventions that went live on the session's repo since
 * its last prompt, with `rulesAt`, the
 * cursor the hook sends back as `rulesSince`.
 */
export const postAgentSessionEvent = async (
  req: Request,
  res: Response
): Promise<void> => {
  const identity = await agentIdentity(req, res);
  if (!identity) return;
  const parsed = sessionEventBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    badRequest(res, parsed.error);
    return;
  }
  const body = parsed.data;
  const { workspaceId } = identity;
  const now = new Date();
  const isStop = body.event === 'Stop';
  const isEnd = body.event === 'SessionEnd';

  try {
    // A SessionEnd for a session never seen makes no row. Claude Code on
    // the web runs a warm-up session before the real one, and its only event is
    // SessionEnd: every web session left a second, empty `done` row on the
    // sessions page. A session that ends before it sent anything has nothing
    // to show.
    if (isEnd) {
      const seen = await prisma.agentSession.findUnique({
        where: {
          workspaceId_vendor_sessionId: {
            workspaceId,
            vendor: body.vendor,
            sessionId: body.sessionId,
          },
        },
        select: { id: true },
      });
      if (!seen) {
        res.json({ success: true, data: { id: null, state: 'done' } });
        return;
      }
    }

    const row = await prisma.agentSession.upsert({
      where: {
        workspaceId_vendor_sessionId: {
          workspaceId,
          vendor: body.vendor,
          sessionId: body.sessionId,
        },
      },
      create: {
        workspaceId,
        keyJti: identity.jti ?? 'no-jti',
        vendor: body.vendor,
        sessionId: body.sessionId,
        repo: body.repo ?? null,
        branch: body.branch ?? null,
        lastEvent: body.event,
        prompts: body.event === 'UserPromptSubmit' ? 1 : 0,
        toolCalls: body.toolCalls,
        blocked: body.blocked,
        startedAt: now,
        lastSeenAt: now,
        stoppedAt: isStop ? now : null,
        endedAt: isEnd ? now : null,
        endReason: isEnd ? (body.reason ?? null) : null,
      },
      update: {
        lastEvent: body.event,
        lastSeenAt: now,
        ...(body.repo ? { repo: body.repo } : {}),
        ...(body.branch ? { branch: body.branch } : {}),
        ...(body.event === 'UserPromptSubmit'
          ? { prompts: { increment: 1 } }
          : {}),
        toolCalls: { increment: body.toolCalls },
        blocked: { increment: body.blocked },
        // A later event reopens a stopped turn or an ended session: Claude
        // Code resumes a session under the id it had.
        stoppedAt: isStop ? now : null,
        endedAt: isEnd ? now : null,
        endReason: isEnd ? (body.reason ?? null) : null,
      },
    });

    // Once per session, at its start. SessionStart where a hook sends
    // one (Cursor, the probe); otherwise the session's first prompt, which is
    // where the shipped Claude and Codex hooks make the row: Claude's
    // SessionStart hook makes no network call and Codex's hooks register none.
    const firstPrompt = body.event === 'UserPromptSubmit' && row.prompts === 1;
    let others: Array<ReturnType<typeof sessionView>> | undefined;
    if ((body.event === 'SessionStart' || firstPrompt) && row.repo) {
      const nearby = await prisma.agentSession.findMany({
        where: {
          workspaceId,
          repo: row.repo,
          id: { not: row.id },
          endedAt: null,
          // A stopped turn stays in: `waiting` is a session whose person has
          // not answered yet, still on its branch. Every
          // event stamps last seen, so this bound also ends `waiting` at the
          // 30 minutes where `agentSessionState` reads it `done`.
          lastSeenAt: { gte: new Date(now.getTime() - AGENT_SESSION_IDLE_MS) },
        },
        orderBy: { lastSeenAt: 'desc' },
        take: 10,
      });
      const masker = await modelTransportMasker(workspaceId);
      others = masker.rows(
        nearby.map((other) => sessionView(other, now)),
        SESSION_TEXT_FIELDS
      );
    }

    // The hook vouches for the lines its rule note quoted, and for a save call's
    // quote after the person picked "save" in Claude Code's picker (PreToolUse,
    // door 3 by click). Kept before the reads below, so the agent's capture this
    // turn finds them; a failed write costs that capture its full weight, never
    // this event.
    if (
      body.statedHashes?.length &&
      (body.event === 'UserPromptSubmit' ||
        body.event === 'SessionStart' ||
        body.event === 'PreToolUse')
    ) {
      try {
        await rememberStatedLines(identity, body.statedHashes);
      } catch (error: unknown) {
        logger.warn('[agent-sessions] stated-line fingerprints not kept', {
          workspaceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // The row is written, so a failed receipt read must not turn this
    // event into a 500 and lose `others` with it. Unread receipts wait.
    let replaced: ReplacedRuleNotice[] = [];
    if (body.event === 'UserPromptSubmit' || body.event === 'SessionStart') {
      try {
        replaced = await readReplacedRules(identity, body.sessionId);
      } catch (error: unknown) {
        logger.warn('[agent-sessions] replaced-rule read failed', {
          workspaceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Door 7: what went live on this repo since the last prompt. `rulesAt` is
    // the cursor the hook keeps for next time, sent only when the read ran, so
    // a failed read is retried on the next prompt rather than skipped.
    let newRules: NewRuleNotice[] = [];
    let rulesAt: string | undefined;
    if (body.event === 'UserPromptSubmit' || body.event === 'SessionStart') {
      try {
        newRules = await readNewRules(identity, row, body.rulesSince, now);
        rulesAt = now.toISOString();
      } catch (error: unknown) {
        logger.warn('[agent-sessions] new-rule read failed', {
          workspaceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // "Where you left off": the rules put live on this repo since the chats
    // the hook's brief names, on a chat's first prompt only. Its own field,
    // because `newRules` is said as "since your last prompt".
    let learned: NewRuleNotice[] = [];
    const learnedFrom = firstPrompt
      ? learnedSinceFloor(body.leftOffSince, now)
      : null;
    if (learnedFrom !== null) {
      try {
        learned = await readNewRules(
          identity,
          row,
          undefined,
          now,
          learnedFrom
        );
      } catch (error: unknown) {
        logger.warn('[agent-sessions] learned-since read failed', {
          workspaceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    res.json({
      success: true,
      data: {
        id: row.id,
        state: agentSessionState(row, now),
        ...(others ? { others } : {}),
        ...(replaced.length > 0 ? { replaced } : {}),
        ...(newRules.length > 0 ? { newRules } : {}),
        ...(learned.length > 0 ? { learned } : {}),
        ...(rulesAt ? { rulesAt } : {}),
      },
    });
  } catch (error: unknown) {
    failed(res, 'record the session event', error);
  }
};
