/**
 * What Harbor learned from one agent session, for the chat that session is.
 *
 * `harbor thread <id>` asks this so the desktop app can show "Harbor learned:
 * ..." at the turn a learning came from, with its state and a way to undo it.
 *
 * A learning is a staged chunk (`staged_memory_chunks`). The correction the
 * prompt hook sends is staged under the agent's own session id
 * (`sourceSessionId`); a capture the agent made over MCP is staged under the
 * MCP session and joined to the agent's session by `agentSessionId`. Both are
 * matched. Only the caller's own captures are read: a session id is not a
 * handle on anyone else's (the same rule `findRevocationTarget` keeps).
 *
 * A capture that restated a live rule reinforced it and staged nothing, so it
 * is not listed: nothing new was learned.
 *
 * A PREFERENCE is never staged: it goes straight to the person's private
 * `personal_preferences` and is given to their agents at once. It is listed
 * too, as a live learning of kind PREFERENCE, matched the same two ways as a
 * capture: by the key it was saved under (`sourceSessionId`), or by the
 * agent's own session (`agentSessionId`), which the session report fills from
 * the `pref_` ref in the agent's transcript. Undo deletes it, the way removing
 * it from Your preferences does.
 */
import type {
  ConventionStatus,
  LearningKind,
  PrismaClient,
  RecommendationStatus,
} from '@prisma/client';

import { RETIRED_PERSONAL_KIND } from '@/lib/kg/capture-kind';

/** The most session ids one request names. A chat is one session, or a few. */
export const SESSION_LEARNINGS_IDS_MAX = 10;

/** The longest session id taken. Agents' ids are UUIDs or close to it. */
export const SESSION_LEARNINGS_ID_MAX_CHARS = 120;

/** The most learnings one answer carries, the oldest first. */
export const SESSION_LEARNINGS_MAX = 100;

/**
 * Where a learning stands:
 *   - `staged`: captured, waiting for review or for its trial to settle.
 *   - `live`: a rule agents are given.
 *   - `dismissed`: undone, dismissed in review, expired, or archived since.
 */
export type SessionLearningStatus = 'staged' | 'live' | 'dismissed';

/** A staged capture's kind, or a person's own preference. */
export type SessionLearningKind = LearningKind | typeof RETIRED_PERSONAL_KIND;

export interface SessionLearning {
  /** The staged chunk's id, or the preference's. */
  id: string;
  /** `lrn_xxxx`, the id the agent was shown, when it has one. */
  shortId: string | null;
  /** The rule as Harbor wrote it down. */
  text: string;
  kind: SessionLearningKind | null;
  status: SessionLearningStatus;
  /** When it was captured, ISO. */
  createdAt: string;
  /** Which session it came from: one of the ids asked about. */
  sessionId: string;
  /** The person's own words it came from, when the prompt hook vouched for them. */
  said: string | null;
  /** The review item it became, once suggested. */
  recommendationId: string | null;
  /** The rule it landed as, once approved: a Convention or a Fact (memory). */
  rule: { type: 'convention' | 'fact'; id: string } | null;
}

type SessionLearningsDb = Pick<
  PrismaClient,
  'stagedMemoryChunk' | 'recommendation' | 'personalPreference'
>;

interface Landed {
  status: RecommendationStatus;
  conventions: { id: string; status: ConventionStatus }[];
  fact: { id: string; status: ConventionStatus } | null;
}

/** A rule's own status, as a learning's. A draft is still waiting for a person. */
function fromRuleStatus(status: ConventionStatus): SessionLearningStatus {
  if (status === 'ACTIVE') return 'live';
  if (status === 'DRAFT') return 'staged';
  return 'dismissed';
}

/**
 * Where one chunk stands, from the chunk and what its review item became. Pure.
 * An approved item whose rule is gone (deleted) reads as dismissed: it is not live.
 */
export function learningStatus(
  chunk: { discardedAt: Date | null; recommendationId: string | null },
  landed: Landed | undefined
): { status: SessionLearningStatus; rule: SessionLearning['rule'] } {
  if (chunk.discardedAt !== null) return { status: 'dismissed', rule: null };
  if (chunk.recommendationId === null || landed === undefined) {
    return { status: 'staged', rule: null };
  }
  if (landed.status === 'PENDING') return { status: 'staged', rule: null };
  if (landed.status === 'DISMISSED') return { status: 'dismissed', rule: null };
  if (landed.fact) {
    return {
      status: fromRuleStatus(landed.fact.status),
      rule: { type: 'fact', id: landed.fact.id },
    };
  }
  // A rule can land on several targets; the live one speaks for it.
  const convention =
    landed.conventions.find((c) => c.status === 'ACTIVE') ??
    landed.conventions[0];
  if (!convention) return { status: 'dismissed', rule: null };
  return {
    status: fromRuleStatus(convention.status),
    rule: { type: 'convention', id: convention.id },
  };
}

function saidOf(evidence: unknown): string | null {
  if (typeof evidence !== 'object' || evidence === null) return null;
  const said = (evidence as Record<string, unknown>).statedBy;
  return typeof said === 'string' && said.trim() !== '' ? said : null;
}

/**
 * The caller's preferences saved in these sessions, as learnings. A preference
 * is live the moment it is kept, and has no review item or rule behind it.
 */
async function sessionPreferences(
  db: Pick<PrismaClient, 'personalPreference'>,
  owner: { workspaceId: string; userId: string },
  ids: string[]
): Promise<SessionLearning[]> {
  const rows = await db.personalPreference.findMany({
    where: {
      workspaceId: owner.workspaceId,
      userId: owner.userId,
      OR: [{ sourceSessionId: { in: ids } }, { agentSessionId: { in: ids } }],
    },
    orderBy: { createdAt: 'asc' },
    take: SESSION_LEARNINGS_MAX,
    select: {
      id: true,
      content: true,
      createdAt: true,
      sourceSessionId: true,
      agentSessionId: true,
    },
  });
  return rows.map((row) => ({
    id: row.id,
    shortId: null,
    text: row.content,
    kind: RETIRED_PERSONAL_KIND,
    status: 'live',
    createdAt: row.createdAt.toISOString(),
    // Matched on one of the two, so one of them is an id asked about.
    sessionId:
      row.sourceSessionId !== null && ids.includes(row.sourceSessionId)
        ? row.sourceSessionId
        : (row.agentSessionId ?? row.sourceSessionId ?? ''),
    said: null,
    recommendationId: null,
    rule: null,
  }));
}

/**
 * The caller's learnings from these sessions, oldest first, at most
 * {@link SESSION_LEARNINGS_MAX}. Staged captures and preferences are read side
 * by side, then the review items the suggested captures became.
 */
export async function listSessionLearnings(
  db: SessionLearningsDb,
  owner: { workspaceId: string; userId: string },
  sessionIds: readonly string[]
): Promise<SessionLearning[]> {
  if (sessionIds.length === 0) return [];
  const ids = [...sessionIds];
  const [captures, preferences] = await Promise.all([
    sessionCaptures(db, owner, ids),
    sessionPreferences(db, owner, ids),
  ]);
  if (preferences.length === 0) return captures;
  return [...captures, ...preferences]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, SESSION_LEARNINGS_MAX);
}

/** The caller's staged captures from these sessions, oldest first. */
async function sessionCaptures(
  db: Pick<PrismaClient, 'stagedMemoryChunk' | 'recommendation'>,
  owner: { workspaceId: string; userId: string },
  ids: string[]
): Promise<SessionLearning[]> {
  const chunks = await db.stagedMemoryChunk.findMany({
    where: {
      workspaceId: owner.workspaceId,
      userId: owner.userId,
      OR: [{ sourceSessionId: { in: ids } }, { agentSessionId: { in: ids } }],
    },
    orderBy: { createdAt: 'asc' },
    take: SESSION_LEARNINGS_MAX,
    select: {
      id: true,
      shortId: true,
      content: true,
      kind: true,
      createdAt: true,
      sourceSessionId: true,
      agentSessionId: true,
      evidence: true,
      discardedAt: true,
      recommendationId: true,
    },
  });
  if (chunks.length === 0) return [];

  const recommendationIds = [
    ...new Set(
      chunks
        .map((chunk) => chunk.recommendationId)
        .filter((id): id is string => id !== null)
    ),
  ];
  const recommendations =
    recommendationIds.length === 0
      ? []
      : await db.recommendation.findMany({
          where: {
            workspaceId: owner.workspaceId,
            id: { in: recommendationIds },
          },
          select: {
            id: true,
            status: true,
            corrections: { select: { id: true, status: true } },
            fact: { select: { id: true, status: true } },
          },
        });
  const landedById = new Map<string, Landed>(
    recommendations.map((rec) => [
      rec.id,
      { status: rec.status, conventions: rec.corrections, fact: rec.fact },
    ])
  );

  return chunks.map((chunk) => {
    const { status, rule } = learningStatus(
      chunk,
      chunk.recommendationId === null
        ? undefined
        : landedById.get(chunk.recommendationId)
    );
    const sessionId = ids.includes(chunk.sourceSessionId)
      ? chunk.sourceSessionId
      : (chunk.agentSessionId ?? chunk.sourceSessionId);
    return {
      id: chunk.id,
      shortId: chunk.shortId,
      text: chunk.content,
      kind: chunk.kind,
      status,
      createdAt: chunk.createdAt.toISOString(),
      sessionId,
      said: saidOf(chunk.evidence),
      recommendationId: chunk.recommendationId,
      rule,
    };
  });
}

/** Why an Undo from the chat did not take the learning back. */
export type UndoLearningRefusal =
  | 'not_found'
  | 'already_promoted'
  | 'shared_proposal';

export interface UndoLearningAnswer {
  ok: boolean;
  /** It was already undone before this press. */
  alreadyRevoked?: boolean;
  /** A live rule it had become was taken out with it. */
  reversed?: boolean;
  error?: UndoLearningRefusal;
  /** With `already_promoted`: the capture policy put it live (true), or a reviewer did (false). */
  autoApproved?: boolean;
}

/** The part of the staging service Undo uses. */
export interface LearningRevoker {
  revokeLearning(args: {
    workspaceId: string;
    sessionId: string;
    userId: string;
    id: string;
    authorUndo: boolean;
  }): Promise<{
    ok: boolean;
    alreadyRevoked?: boolean;
    reversed?: boolean;
    error?: string;
    autoApproved?: boolean;
  }>;
}

/**
 * How Undo takes back a preference: `deletePreference`, the same delete as
 * removing it from Your preferences. `false` when the person has no such row.
 */
export type PreferenceForgetter = (
  owner: { workspaceId: string; userId: string },
  id: string
) => Promise<boolean>;

/**
 * A save's id as `harbor_record_learning` showed it to the agent: `lrn_xxxx` for a
 * capture, `pref_<id>` for a preference (`mcp-server/src/tools/record-learning.ts`).
 */
export const SAVED_REF_PATTERN = /^(lrn|pref)_([A-Za-z0-9]{1,32})$/;

/** The most refs one link names. */
export const SAVED_REFS_MAX = 10;

/**
 * How far back a `lrn_` ref is looked for. It is four hex characters, unique only
 * within the connection that saved it, so across a person's history two captures can
 * share one; within a day of saving, one of theirs is the one the chat means.
 */
export const SAVED_REF_RECENT_MS = 24 * 60 * 60 * 1000;

/** The caller's one capture saved under `ref` lately, or null when none is, or several are. */
async function recentChunkByRef(
  db: Pick<PrismaClient, 'stagedMemoryChunk'>,
  owner: { workspaceId: string; userId: string },
  ref: string,
  now: Date,
  unlinkedOnly = false
): Promise<{ id: string; sourceSessionId: string } | null> {
  const rows = await db.stagedMemoryChunk.findMany({
    where: {
      workspaceId: owner.workspaceId,
      userId: owner.userId,
      shortId: ref,
      createdAt: { gte: new Date(now.getTime() - SAVED_REF_RECENT_MS) },
      ...(unlinkedOnly ? { agentSessionId: null } : {}),
    },
    take: 2,
    select: { id: true, sourceSessionId: true },
  });
  // Two of theirs answer to it: tying or undoing either could be the wrong one.
  return rows.length === 1 ? rows[0] : null;
}

/**
 * Tie learnings an agent saved in a chat to that chat's own session id, so the
 * chat finds them (`listSessionLearnings`) after it is read again.
 *
 * Harbor's MCP server files a save under its connection's id (`Mcp-Session-Id`),
 * never the agent's session: the agent's session hook joins the two later from the
 * transcript (`bridgeSessionCaptures`). A chat Harbor ran itself saw both ids in
 * the run (the chat it ran, and the `lrn_`/`pref_` id the tool answered), so the
 * app says so at once, through this.
 *
 * Only the caller's own rows, and only ones not yet tied to a session: like the
 * hook's join, it is written once. Answers how many it tied.
 */
export async function linkSessionLearnings(
  db: Pick<PrismaClient, 'stagedMemoryChunk' | 'personalPreference'>,
  owner: { workspaceId: string; userId: string },
  sessionId: string,
  refs: readonly string[],
  now: Date = new Date()
): Promise<{ linked: number }> {
  const parsed = [...new Set(refs)]
    .slice(0, SAVED_REFS_MAX)
    .map((ref) => SAVED_REF_PATTERN.exec(ref))
    .filter((match): match is RegExpExecArray => match !== null);
  const chunks = (
    await Promise.all(
      parsed
        .filter((match) => match[1] === 'lrn')
        .map((match) => recentChunkByRef(db, owner, match[0], now, true))
    )
  ).filter(
    (row): row is { id: string; sourceSessionId: string } => row !== null
  );
  const preferenceIds = parsed
    .filter((match) => match[1] === 'pref')
    .map((match) => match[2]);

  let linked = 0;
  if (chunks.length > 0) {
    const { count } = await db.stagedMemoryChunk.updateMany({
      where: {
        id: { in: chunks.map((row) => row.id) },
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        agentSessionId: null,
      },
      data: { agentSessionId: sessionId },
    });
    linked += count;
  }
  if (preferenceIds.length > 0) {
    const { count } = await db.personalPreference.updateMany({
      where: {
        id: { in: preferenceIds },
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        agentSessionId: null,
      },
      data: { agentSessionId: sessionId },
    });
    linked += count;
  }
  return { linked };
}

/**
 * Undo in the chat: take back one learning the caller recorded. Found among the
 * caller's own rows only, then revoked in the session that recorded it, as the
 * person's own Undo (`authorUndo`): a proposal only they stand behind is
 * withdrawn, a rule the capture policy put live while they are its sole author
 * is archived, and a reviewer's approval stands.
 *
 * An id that is no staged capture of theirs may be one of their preferences,
 * which nobody reviewed and nobody else holds: it is deleted.
 *
 * `id` may also be the `lrn_`/`pref_` id the agent was shown, for the card a
 * chat shows while its answer is still coming in (`SAVED_REF_PATTERN`).
 */
export async function undoSessionLearning(
  db: Pick<PrismaClient, 'stagedMemoryChunk'>,
  staging: LearningRevoker,
  forgetPreference: PreferenceForgetter,
  owner: { workspaceId: string; userId: string },
  id: string,
  now: Date = new Date()
): Promise<UndoLearningAnswer> {
  // A save's id as the agent was shown it, from a chat whose answer is still coming in.
  const ref = SAVED_REF_PATTERN.exec(id);
  if (ref?.[1] === 'pref') {
    const forgotten = await forgetPreference(owner, ref[2]);
    return forgotten ? { ok: true } : { ok: false, error: 'not_found' };
  }
  const chunk = ref
    ? await recentChunkByRef(db, owner, id, now)
    : await db.stagedMemoryChunk.findFirst({
        where: { id, workspaceId: owner.workspaceId, userId: owner.userId },
        select: { id: true, sourceSessionId: true },
      });
  if (!chunk && ref) return { ok: false, error: 'not_found' };
  if (!chunk) {
    const forgotten = await forgetPreference(owner, id);
    return forgotten ? { ok: true } : { ok: false, error: 'not_found' };
  }
  const result = await staging.revokeLearning({
    workspaceId: owner.workspaceId,
    sessionId: chunk.sourceSessionId,
    userId: owner.userId,
    id: chunk.id,
    authorUndo: true,
  });
  if (result.ok) {
    return {
      ok: true,
      ...(result.alreadyRevoked ? { alreadyRevoked: true } : {}),
      ...(result.reversed ? { reversed: true } : {}),
    };
  }
  const error: UndoLearningRefusal =
    result.error === 'already_promoted' || result.error === 'shared_proposal'
      ? result.error
      : 'not_found';
  return {
    ok: false,
    error,
    ...(result.autoApproved !== undefined
      ? { autoApproved: result.autoApproved }
      : {}),
  };
}
