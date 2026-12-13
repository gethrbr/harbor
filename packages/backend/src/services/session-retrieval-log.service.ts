import { type PrismaClient } from '@prisma/client';

import {
  CITATION_ORDINAL_MAX,
  CITATION_ORDINAL_UNNUMBERED,
} from '@/lib/constants/context-budget';
import type {
  IssuedOrdinals,
  OrdinalAssigner,
} from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';

// Mid-session retrieval capture: a durable per-session accumulator of the
// atoms served by `get_knowledge` / `search_knowledge` calls, so session-close
// reinforcement covers every retrieved atom. `drainSessionRetrievals` returns
// the union and marks the rows drained. `KG_SESSION_CAPTURE_ENABLED=false` is
// the kill switch. Writes never throw; reads degrade to "no extra atoms".

/**
 * Where a row came from.
 *
 * `SESSION_BUNDLE`: the eager first-prompt injection for a bare-CLI / IDE
 * session, recorded server-side so we reinforce what we served.
 * `ASK`: a person asking the graph in a browser.
 * `TOOL_CONTEXT`: the pull side, on the first touch of a file. It fires far
 * more often than the push, so merged it would swamp first-prompt numbers.
 * `SUBAGENT`: a subagent handed its parent's blocks. It shares the parent's
 * `sessionId`, so it needs its own source.
 */
export type SessionRetrievalSource =
  | 'GET_KNOWLEDGE'
  | 'SEARCH_KNOWLEDGE'
  | 'SESSION_BUNDLE'
  | 'TOOL_CONTEXT'
  | 'ASK'
  | 'SUBAGENT';

/** Single env gate for the whole session-capture feature (default on). */
export function isSessionCaptureEnabled(): boolean {
  return process.env.KG_SESSION_CAPTURE_ENABLED !== 'false';
}

// Per-session ordinals ("the return leg", serve half).
//
// The block renders `[#7]` in front of a fact's line, and the agent can later
// say "applied #7". That is far shorter than a raw atom id, and an ordinal only
// resolves against the server's own served-set row for that session, so
// reinforcement stays server-authoritative.

/**
 * Allocate the `[#n]` a set of atoms should render with in this session.
 * Read-only: the caller persists them with `appendSessionRetrieval`.
 *
 * Rules, in order:
 *  1. Stable within a session: an atom already served keeps its ordinal.
 *  2. Monotonic from 1, past the highest ordinal already issued.
 *  3. Overflow is unnumbered, not wrapped (see `CITATION_ORDINAL_MAX`).
 *  4. A second pass of one serve gets the first pass's numbers as
 *     `issuedThisServe`. Rows are read without filtering `drainedAt`.
 * Returns an array parallel to `atomIds`; on error every atom is unnumbered.
 */
export async function assignSessionOrdinals(
  prisma: PrismaClient,
  args: {
    workspaceId: string;
    userId?: string;
    sessionId: string;
    atomIds: readonly string[];
    /** Numbers the first pass of this serve issued, not yet logged (rule 4). */
    issuedThisServe?: IssuedOrdinals;
  }
): Promise<number[]> {
  const { workspaceId, userId, sessionId, atomIds, issuedThisServe } = args;
  const unnumbered = (): number[] =>
    atomIds.map(() => CITATION_ORDINAL_UNNUMBERED);

  // Ordinals ride the served-set log, so they are off exactly when it is: with
  // capture disabled nothing records the numbering, and a number the server can't
  // resolve later is worse than no number at all.
  if (!isSessionCaptureEnabled()) return unnumbered();
  if (atomIds.length === 0) return [];

  try {
    // Same scoping convention as the drain: a userId-scoped caller only ever
    // sees its own person's rows for this session.
    const where =
      userId === undefined
        ? { workspaceId, sessionId }
        : { workspaceId, userId, sessionId };
    const rows = await prisma.sessionRetrievalLog.findMany({
      where,
      select: { atomIds: true, ordinals: true },
    });

    // Rule 4: the serve's own earlier pass is a row it has not written yet, and
    // it goes through the same length-mismatch rule as a logged one.
    const ledger = issuedThisServe ? [...rows, issuedThisServe] : rows;
    const issued = new Map<string, number>();
    let highest = 0;
    for (const row of ledger) {
      // Length mismatch, so this row carries no usable numbering. Skip it whole;
      // pairing by index across a mismatch would invent citations.
      if (row.ordinals.length !== row.atomIds.length) continue;
      for (let i = 0; i < row.atomIds.length; i++) {
        const ordinal = row.ordinals[i];
        if (ordinal <= CITATION_ORDINAL_UNNUMBERED) continue;
        if (ordinal > highest) highest = ordinal;
        const existing = issued.get(row.atomIds[i]);
        // Two different numbers for one atom across rows: a partial write raced.
        // Keep the lower (the one the earlier bundle rendered) and count it.
        if (existing === undefined) {
          issued.set(row.atomIds[i], ordinal);
        } else if (ordinal < existing) {
          issued.set(row.atomIds[i], ordinal);
          counter('kg.citation.ambiguous', { workspaceId });
        } else if (ordinal > existing) {
          counter('kg.citation.ambiguous', { workspaceId });
        }
      }
    }

    let overflowed = 0;
    const out = atomIds.map((atomId) => {
      const existing = issued.get(atomId);
      if (existing !== undefined) return existing;
      if (highest >= CITATION_ORDINAL_MAX) {
        overflowed++;
        return CITATION_ORDINAL_UNNUMBERED;
      }
      highest += 1;
      // Cache within this call too, so a duplicated id in one bundle can't
      // consume two numbers.
      issued.set(atomId, highest);
      return highest;
    });

    if (overflowed > 0) {
      counter('kg.citation.overflow', { workspaceId });
      logger.info('[session-retrieval] ordinal overflow: atoms unnumbered', {
        workspaceId,
        sessionId,
        overflowed,
      });
    }
    return out;
  } catch (err) {
    counter('kg.citation.assign_failed', { workspaceId });
    logger.warn(
      '[session-retrieval] ordinal assignment failed (non-blocking)',
      {
        workspaceId,
        sessionId,
        error: err instanceof Error ? err.message : 'unknown',
      }
    );
    return unnumbered();
  }
}

/**
 * Build the ordinal assigner for a session, or `undefined` when this bundle
 * should render unnumbered.
 *
 * `undefined` is the single "render unnumbered" signal the KG service keys
 * off, so the char-budget reservation and the `[#n]` prefix stay in step.
 * Ordinals need a session with a served-set row: no session or no capture
 * means no numbering.
 */
export function sessionOrdinalAssigner(
  prisma: PrismaClient,
  args: {
    workspaceId: string;
    userId?: string;
    /** Nullable on purpose: several callers hold a `string | null` session claim
     * and "no session" is a first-class answer here, not a caller-side branch. */
    sessionId?: string | null;
  }
): OrdinalAssigner | undefined {
  const { workspaceId, userId, sessionId } = args;
  if (!sessionId) return undefined; // no session, so nothing to number against
  if (!isSessionCaptureEnabled()) return undefined;
  return (atomIds: string[], issuedThisServe?: IssuedOrdinals) =>
    assignSessionOrdinals(prisma, {
      workspaceId,
      userId,
      sessionId,
      atomIds,
      issuedThisServe,
    });
}

interface AppendSessionRetrievalInput {
  readonly workspaceId: string;
  /**
   * The person the session belongs to. Optional for older callers; the CLI
   * bundle/report path always supplies it, and the userId-scoped drain relies on
   * it to isolate one person's session from another's.
   */
  readonly userId?: string;
  /**
   * The space (Space) scope the served atoms were ranked in, omitted or null
   * for workspace-only sessions. Lets `/context/session-report` reinforce
   * space-scoped served atoms, and lets a mid-session `record_learning` default
   * its capture scope to this repo's Space (see `resolveSessionCaptureScope`).
   */
  readonly spaceId?: string;
  /**
   * Null means this recall happened on a surface with no resolvable session key
   * (an MCP client that echoes no `Mcp-Session-Id`, stdio, an autonomous run).
   * The row is still written, unkeyed, unnumbered and un-citable, because
   * `attributionCoverage` needs it as a denominator.
   */
  readonly sessionId: string | null;
  /**
   * Which client asked ("claude-code", "cursor", ...). The axis coverage is
   * split by; null when the caller cannot tell.
   */
  readonly surface?: string | null;
  /**
   * The repo this recall ran in, from
   * `resolveContextScope().resolvedRepoBindingId`. Null when the caller sent no
   * origin (Ask, `search_knowledge`) or one nobody has bound.
   *
   * Pass it on every row, including empty and unkeyed ones: per-repo coverage
   * needs the skipped rows as a denominator. Unlike `spaceId`, it carries no
   * scope that could move a mid-session capture.
   */
  readonly repoBindingId?: string | null;
  readonly source: SessionRetrievalSource;
  readonly atomIds: readonly string[];
  /**
   * The `[#n]` each served atom rendered with, parallel to `atomIds` (from
   * `assignSessionOrdinals`). Omitted by surfaces that render no ordinals
   * (search results, scope-only rows). A length mismatch is dropped rather than
   * stored, because a mis-paired row would resolve citations to the wrong atoms.
   */
  readonly ordinals?: readonly number[];
  /**
   * The rank each atom won its slot at, parallel to `atomIds`, from
   * `deriveRetrievalRanks(result.selectionScores, atomIds.length)`. 0-based
   * among the atoms that were ranked; `-1` for a force-included always-on atom.
   *
   * Omitted by surfaces that run no ranked bundle (`SEARCH_KNOWLEDGE`, the
   * contextless branch). A length mismatch is dropped rather than stored, as for
   * `ordinals`.
   */
  readonly ranks?: readonly number[];
  /**
   * The terms retrieval ranked this bundle on, from
   * `KnowledgeContextResult.queryTokens`. It turns the row into a record of what
   * was asked and what came back, and it is what lets an empty recall persist at
   * all (see the early return below). Pass it on every block-rendering surface;
   * omit it on `search_knowledge` and scope-only touches.
   */
  readonly queryTokens?: readonly string[];
  /**
   * The rendered size of the block this serve put in the caller's context, from
   * `KnowledgeContextResult.chars` (`block.length`). Pass it on every path that
   * renders a bundle, including empty ones, where `0` is a measured zero.
   *
   * Omit it, never pass 0, on a surface that renders no bundle (`search_knowledge`,
   * Ask): a fabricated 0 would dilute every per-bundle average. Absent is not
   * empty.
   */
  readonly blockChars?: number | null;
  /**
   * Why the ranked half was declined, from `KnowledgeContextResult.suppressedReason`.
   * Absent on every serve that was not declined, which is the majority.
   *
   * It is the row's only way to tell a refusal from a failure: a turn the gate
   * silenced is otherwise indistinguishable from a retrieval miss. Pass it even
   * when `atomIds` is non-empty, since a declined turn still delivers its
   * always-on block.
   */
  readonly suppressedReason?: string | null;
  /**
   * The rerank stage's verdict, from `KnowledgeContextResult.rerankShadow`.
   * Absent whenever the stage did not run (every row while `KG_RERANK_MODE` is
   * `off`).
   *
   * Recording which atom the incumbent order put first and which the
   * cross-encoder would have put first lets the comparison be measured against
   * `SessionCitation.citedAtomIds`. The ids are candidates, not necessarily
   * served atoms, so intersect with `atomIds` before scoring either pick.
   */
  readonly rerankShadow?: {
    readonly mode: string;
    readonly topBefore?: string;
    readonly topAfter?: string;
    readonly displaced?: number;
    /** Shadow only: the served atoms `live` would have kept out. */
    readonly dropped?: readonly string[];
  } | null;
  /**
   * Write the row already stamped `drainedAt`, so no close ever reinforces it.
   *
   * For a serve whose atoms are already on another row of the same session,
   * which that row's drain reinforces: a `SUBAGENT` row repeats the parent's
   * atoms, and draining it would reinforce twice for one serve.
   */
  readonly alreadyDrained?: boolean;
}

/**
 * Fire-and-forget: record the atom IDs a mid-session retrieval returned. No-op
 * when the feature is off or there are no atoms. Never throws.
 */
export async function appendSessionRetrieval(
  prisma: PrismaClient,
  input: AppendSessionRetrievalInput
): Promise<void> {
  if (!isSessionCaptureEnabled()) return;
  // Skip a genuinely empty touch, but still persist a scope-only row (empty
  // atomIds + a resolved Space) so a relevance-gated session can anchor a
  // mid-session `record_learning` to its repo scope. `queryTokens` is the third
  // thing worth a row: an empty recall is only diagnosable next to its query.
  // A query-less touch no-ops, and `suppressedReason` does not join this guard,
  // since it would add rows and shift `attributedSessions` for every metric.
  if (
    input.atomIds.length === 0 &&
    !input.spaceId &&
    (input.queryTokens?.length ?? 0) === 0
  ) {
    return;
  }
  // A mis-paired ordinal array is worse than none: resolution pairs by index, so
  // storing a mismatch would hand `#7` to whichever atom happens to sit there.
  // Drop it and count; never truncate to fit.
  const ordinalsMatch =
    input.ordinals !== undefined &&
    input.ordinals.length === input.atomIds.length;
  if (input.ordinals !== undefined && !ordinalsMatch) {
    counter('kg.citation.dropped', {
      workspaceId: input.workspaceId,
      reason: 'length_mismatch',
    });
    logger.warn('[session-retrieval] ordinals/atomIds length mismatch', {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      atomIds: input.atomIds.length,
      ordinals: input.ordinals.length,
    });
  }
  // Same rule as `ordinals`, enforced here rather than trusted to the caller.
  // Unlike ordinals this is not gated on a session key: a rank is a property of
  // the bundle, so an unkeyed serve still carries a true ranking.
  const ranksMatch =
    input.ranks !== undefined && input.ranks.length === input.atomIds.length;
  if (input.ranks !== undefined && !ranksMatch) {
    counter('kg.retrieval.rank_dropped', {
      workspaceId: input.workspaceId,
      reason: 'length_mismatch',
    });
    logger.warn('[session-retrieval] ranks/atomIds length mismatch', {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      atomIds: input.atomIds.length,
      ranks: input.ranks.length,
    });
  }
  // An unkeyed row carries no ordinals, enforced here rather than trusted to the
  // caller. `sessionOrdinalAssigner` already returns undefined without a key, so
  // this should be unreachable; it is a hard stop because a citation resolving
  // against the wrong session is worse than a missing one. Counted, not silent.
  const keyed =
    typeof input.sessionId === 'string' && input.sessionId.length > 0;
  if (!keyed && ordinalsMatch && (input.ordinals?.length ?? 0) > 0) {
    counter('kg.citation.dropped', {
      workspaceId: input.workspaceId,
      reason: 'ordinals_without_session',
    });
    logger.warn('[session-retrieval] ordinals supplied for an unkeyed serve', {
      workspaceId: input.workspaceId,
      source: input.source,
      surface: input.surface ?? 'unknown',
    });
  }
  try {
    await prisma.sessionRetrievalLog.create({
      data: {
        workspaceId: input.workspaceId,
        userId: input.userId ?? null,
        spaceId: input.spaceId ?? null,
        // Unconditional, unlike `spaceId`. See the field docs.
        repoBindingId: input.repoBindingId ?? null,
        sessionId: keyed ? input.sessionId : null,
        surface: input.surface ?? null,
        source: input.source,
        atomIds: [...input.atomIds],
        ordinals: keyed && ordinalsMatch ? [...(input.ordinals ?? [])] : [],
        ranks: ranksMatch ? [...(input.ranks ?? [])] : [],
        queryTokens: [...(input.queryTokens ?? [])],
        // Normalized here because NULL means "not measured": a NaN or negative size
        // from a caller would otherwise persist and be summed. Anything that is not a
        // finite non-negative integer stores as NULL.
        blockChars:
          typeof input.blockChars === 'number' &&
          Number.isFinite(input.blockChars) &&
          input.blockChars >= 0
            ? Math.round(input.blockChars)
            : null,
        // Normalized to NULL on an empty string, since `''` would read as a nameless
        // extra decline reason in every GROUP BY.
        suppressedReason: input.suppressedReason?.trim()
          ? input.suppressedReason.trim()
          : null,
        // Flattened onto typed columns rather than one JSON blob, because the metrics
        // layer asks aggregate questions ("how often does the pick change").
        rerankMode: input.rerankShadow?.mode ?? null,
        rerankTopBefore: input.rerankShadow?.topBefore ?? null,
        rerankTopAfter: input.rerankShadow?.topAfter ?? null,
        rerankDisplaced:
          typeof input.rerankShadow?.displaced === 'number' &&
          Number.isFinite(input.rerankShadow.displaced)
            ? input.rerankShadow.displaced
            : null,
        rerankDropped: [...(input.rerankShadow?.dropped ?? [])],
        ...(input.alreadyDrained === true ? { drainedAt: new Date() } : {}),
      },
    });
  } catch (err) {
    /*
     * This failure retires rules. Non-blocking is right, but this row is the
     * evidence that a rule reached an agent (`Convention.lastServedAt` is stamped
     * from it), so a run of failures makes rules in use look silent. The counter
     * makes it alertable, and `source` says which surface stopped being recorded.
     */
    counter('kg.retrieval.append_failed', {
      workspaceId: input.workspaceId,
      source: input.source,
    });
    logger.warn('[session-retrieval] append failed (non-blocking)', {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      source: input.source,
      error: err instanceof Error ? err.message : 'unknown',
    });
  }
}

interface DrainedSessionRetrievals {
  /**
   * De-duplicated union of the atoms this call actually drained - i.e. the rows
   * that were still undrained. Empty on a replay, which is what keeps
   * reinforcement exactly-once.
   */
  readonly atomIds: string[];
  /**
   * Served-set rows, still paired `(atomIds[i], ordinals[i])`, for resolving a
   * citation.
   *
   * The session's whole served set, drained rows included, and not the set
   * `atomIds` was computed from: an ordinal resolves against what the agent was
   * shown, which stays true after a close consumed the row for reinforcement.
   * Returned rather than re-queryable, so resolution cannot run against a set
   * that has moved on.
   */
  readonly rows: ReadonlyArray<{
    readonly atomIds: string[];
    readonly ordinals: number[];
  }>;
}

const EMPTY_RETRIEVAL_DRAIN: DrainedSessionRetrievals = {
  atomIds: [],
  rows: [],
};

/**
 * Drain this session's undrained retrievals for reinforcement, and hand back the
 * session's full served-set history for citation resolution.
 *
 * "Read-once" is a property of `drainedAt`, not of deletion: the rows stay,
 * stamped, so `assignSessionOrdinals` and citation resolution keep working for
 * the life of the session while a replayed close reinforces nothing.
 * Returns an empty drain when the feature is off, nothing was captured, or on
 * any error.
 */
export async function drainSessionRetrievals(
  prisma: PrismaClient,
  workspaceId: string,
  sessionId: string,
  userId?: string
): Promise<DrainedSessionRetrievals> {
  if (!isSessionCaptureEnabled()) return EMPTY_RETRIEVAL_DRAIN;
  try {
    // When a `userId` is supplied (the CLI `/context/session-report` path),
    // the drain is scoped to that person's own sessions, so a caller can only
    // reinforce the served-set of a session that belongs to their token. A
    // caller that omits it drains by (workspaceId, sessionId) alone.
    const where =
      userId === undefined
        ? { workspaceId, sessionId }
        : { workspaceId, userId, sessionId };
    // One query, then partition. The reinforcement set and the resolution set
    // differ only by `drainedAt`, so a second round-trip would buy nothing but a
    // window for them to disagree.
    const rows = await prisma.sessionRetrievalLog.findMany({
      where,
      select: { id: true, atomIds: true, ordinals: true, drainedAt: true },
    });
    if (rows.length === 0) return EMPTY_RETRIEVAL_DRAIN;
    const fresh = rows.filter((r) => r.drainedAt === null);
    const union = new Set<string>();
    for (const row of fresh) for (const id of row.atomIds) union.add(id);
    if (fresh.length > 0) {
      await prisma.sessionRetrievalLog.updateMany({
        where: { id: { in: fresh.map((r) => r.id) } },
        data: { drainedAt: new Date() },
      });
    }
    return {
      atomIds: [...union],
      rows: rows.map((r) => ({ atomIds: r.atomIds, ordinals: r.ordinals })),
    };
  } catch (err) {
    logger.warn('[session-retrieval] drain failed (non-blocking)', {
      workspaceId,
      sessionId,
      error: err instanceof Error ? err.message : 'unknown',
    });
    return EMPTY_RETRIEVAL_DRAIN;
  }
}

/**
 * A session's served set, read without draining it. It is the input to the
 * compaction repair: when a host compacts a session away, the agent holds none
 * of the block we sent, and the server knows what it sent.
 *
 * Restoring that cannot come back empty for a session that was served
 * something, and it re-uses the ordinals the agent saw, so `harbor-applied: #3`
 * keeps naming the same atom across the compaction. First ordinal wins on a
 * repeat. Never drains: reinforcement is the close path's job.
 */
interface SessionServedSet {
  /** De-duplicated, in the order the session was served them. */
  readonly atomIds: string[];
  /** Parallel to `atomIds`; `0` for an atom that rendered unnumbered. */
  readonly ordinals: number[];
  /** The scope the atoms were served in, for re-loading the right manifest. */
  readonly spaceId: string | null;
}

const EMPTY_SERVED_SET: SessionServedSet = {
  atomIds: [],
  ordinals: [],
  spaceId: null,
};

export async function readSessionServedSet(
  prisma: PrismaClient,
  args: {
    workspaceId: string;
    userId: string;
    sessionId: string;
    /**
     * Only what was served after this epoch ms. The caller passes the session's
     * last restore, since a compaction dropped everything served before it
     * (`session-restore-mark.ts`). Omitted: the whole session.
     */
    servedAfter?: number;
  }
): Promise<SessionServedSet> {
  const { workspaceId, userId, sessionId, servedAfter } = args;
  if (!isSessionCaptureEnabled()) return EMPTY_SERVED_SET;
  try {
    // Always `userId`-scoped, the same rule `drainSessionReport` follows: a person
    // can only read back their own session's served set, so a restore cannot read
    // a different person's bundle out of the log.
    const rows = await prisma.sessionRetrievalLog.findMany({
      where: {
        workspaceId,
        userId,
        sessionId,
        ...(servedAfter !== undefined
          ? { occurredAt: { gt: new Date(servedAfter) } }
          : {}),
      },
      select: { atomIds: true, ordinals: true, spaceId: true },
      orderBy: { occurredAt: 'asc' },
    });
    if (rows.length === 0) return EMPTY_SERVED_SET;

    const seen = new Set<string>();
    const atomIds: string[] = [];
    const ordinals: number[] = [];
    let spaceId: string | null = null;
    for (const row of rows) {
      if (spaceId === null && row.spaceId) spaceId = row.spaceId;
      row.atomIds.forEach((atomId, i) => {
        if (seen.has(atomId)) return;
        seen.add(atomId);
        atomIds.push(atomId);
        // A row written before ordinals existed, or by a degraded assigner, has
        // a shorter array than its atoms. `0` is `CITATION_ORDINAL_UNNUMBERED`
        // and renders no handle, which is right: inventing a number here would
        // point the agent at something it never read.
        ordinals.push(row.ordinals[i] ?? 0);
      });
    }
    return { atomIds, ordinals, spaceId };
  } catch (err) {
    logger.warn('[session-retrieval] served-set read failed (non-blocking)', {
      workspaceId,
      sessionId,
      error: err instanceof Error ? err.message : 'unknown',
    });
    return EMPTY_SERVED_SET;
  }
}

interface DrainedSessionReport {
  /**
   * De-duplicated union of the atoms this call actually drained. Empty on a
   * replay, which is what makes reinforcement exactly-once.
   */
  readonly atomIds: string[];
  readonly spaceId: string | null;
  /**
   * Served-set rows, still paired `(atomIds[i], ordinals[i])`, so the caller can
   * resolve a citation.
   *
   * The session's whole served set, drained rows included: a citation names what
   * the agent was shown, even after a close consumed the row for reinforcement.
   * Returned rather than re-queryable so resolution happens in the same call as
   * the drain and cannot race the stamp it wrote.
   */
  readonly rows: ReadonlyArray<{
    readonly atomIds: string[];
    readonly ordinals: number[];
  }>;
}

const EMPTY_DRAIN: DrainedSessionReport = {
  atomIds: [],
  spaceId: null,
  rows: [],
};

/**
 * Server-authoritative drain for the bare-CLI / IDE `/context/session-report`.
 * Unlike `drainSessionRetrievals` it is always `userId`-scoped, so a person can
 * only drain and read their own session's served set, and it also returns the
 * `spaceId` the atoms were served in so the caller can reinforce
 * space-scoped atoms (the client supplies no atomIds). Idempotent: a replayed
 * report finds no undrained rows and reinforces nothing.
 */
export async function drainSessionReport(
  prisma: PrismaClient,
  args: { workspaceId: string; userId: string; sessionId: string }
): Promise<DrainedSessionReport> {
  const { workspaceId, userId, sessionId } = args;
  if (!isSessionCaptureEnabled()) return EMPTY_DRAIN;
  try {
    const where = { workspaceId, userId, sessionId };
    const rows = await prisma.sessionRetrievalLog.findMany({
      where,
      select: {
        id: true,
        atomIds: true,
        spaceId: true,
        ordinals: true,
        drainedAt: true,
      },
    });
    if (rows.length === 0) return EMPTY_DRAIN;
    const fresh = rows.filter((r) => r.drainedAt === null);
    const union = new Set<string>();
    for (const row of fresh) for (const id of row.atomIds) union.add(id);
    // One CLI session resolves to one scope, so the first non-null wins. It is read
    // off the whole history, not just `fresh`, so a replayed report can still scope
    // the citation row it writes.
    let spaceId: string | null = null;
    for (const row of rows) {
      if (row.spaceId) {
        spaceId = row.spaceId;
        break;
      }
    }
    if (fresh.length > 0) {
      await prisma.sessionRetrievalLog.updateMany({
        where: { id: { in: fresh.map((r) => r.id) } },
        data: { drainedAt: new Date() },
      });
    }
    return {
      atomIds: [...union],
      spaceId,
      rows: rows.map((r) => ({ atomIds: r.atomIds, ordinals: r.ordinals })),
    };
  } catch (err) {
    logger.warn('[session-retrieval] report drain failed (non-blocking)', {
      workspaceId,
      sessionId,
      error: err instanceof Error ? err.message : 'unknown',
    });
    return EMPTY_DRAIN;
  }
}

/** One subagent serve a session report carries (`hooks/_subagent.mjs`). */
interface SubagentServe {
  /** The host's id for the subagent. A client-side key: it is not stored. */
  readonly agentId: string;
  /** The `[#n]` the block it was handed rendered, issued earlier in this session. */
  readonly ordinals: number[];
  /** The block's size, when the hook measured it. */
  readonly chars?: number;
}

/** Ceiling on subagent serves per report. A turn that starts more is rare. */
export const MAX_SUBAGENT_SERVES = 20;

const SUBAGENT_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * Normalize a report's `subagentServed`. `null` when absent or not an array; an
 * entry that is not `{ agentId, ordinals[] }` with a well-formed id is dropped,
 * and an ordinal outside `1..CITATION_ORDINAL_MAX` never reaches resolution.
 */
export function parseSubagentServed(value: unknown): SubagentServe[] | null {
  if (value === undefined || value === null || !Array.isArray(value))
    return null;
  const out: SubagentServe[] = [];
  for (const raw of value) {
    if (out.length >= MAX_SUBAGENT_SERVES) break;
    if (raw === null || typeof raw !== 'object') continue;
    const { agentId, ordinals, chars } = raw as {
      agentId?: unknown;
      ordinals?: unknown;
      chars?: unknown;
    };
    if (typeof agentId !== 'string' || !SUBAGENT_ID_PATTERN.test(agentId))
      continue;
    if (!Array.isArray(ordinals)) continue;
    const valid = [
      ...new Set(
        ordinals.filter(
          (n): n is number =>
            Number.isInteger(n) && n >= 1 && n <= CITATION_ORDINAL_MAX
        )
      ),
    ];
    out.push({
      agentId,
      ordinals: valid,
      ...(typeof chars === 'number' && Number.isInteger(chars) && chars >= 0
        ? { chars }
        : {}),
    });
  }
  return out;
}

/**
 * Write one `SUBAGENT` served row per subagent serve, its ordinals resolved
 * against the session's own served history. Returns how many rows it wrote.
 *
 * The client supplies no atom ids. A subagent was handed blocks this server
 * already served to the same session, so an ordinal the session was not issued
 * resolves to nothing and is dropped, as a citation's would be
 * (`recordSessionCitation`).
 *
 * Written pre-drained: the parent's own rows carry these atoms and their drain
 * reinforces them. This row records that a second context saw them.
 */
export async function recordSubagentServes(
  prisma: PrismaClient,
  args: {
    workspaceId: string;
    userId: string;
    sessionId: string;
    spaceId: string | null;
    surface: string;
    rows: DrainedSessionReport['rows'];
    serves: readonly SubagentServe[];
  }
): Promise<number> {
  const atomByOrdinal = new Map<number, string>();
  for (const row of args.rows) {
    row.atomIds.forEach((atomId, i) => {
      const ordinal = row.ordinals[i];
      if (
        ordinal !== undefined &&
        ordinal !== CITATION_ORDINAL_UNNUMBERED &&
        !atomByOrdinal.has(ordinal)
      ) {
        atomByOrdinal.set(ordinal, atomId);
      }
    });
  }
  let written = 0;
  for (const serve of args.serves) {
    const atomIds: string[] = [];
    const ordinals: number[] = [];
    for (const ordinal of serve.ordinals) {
      const atomId = atomByOrdinal.get(ordinal);
      if (atomId === undefined) continue;
      atomIds.push(atomId);
      ordinals.push(ordinal);
    }
    if (atomIds.length === 0) {
      counter('kg.retrieval.subagent_serve', {
        workspaceId: args.workspaceId,
        state: 'unresolved',
      });
      continue;
    }
    await appendSessionRetrieval(prisma, {
      workspaceId: args.workspaceId,
      userId: args.userId,
      spaceId: args.spaceId ?? undefined,
      sessionId: args.sessionId,
      surface: args.surface,
      source: 'SUBAGENT',
      atomIds,
      ordinals,
      blockChars: serve.chars,
      alreadyDrained: true,
    });
    counter('kg.retrieval.subagent_serve', {
      workspaceId: args.workspaceId,
      state: 'recorded',
    });
    written += 1;
  }
  return written;
}

/**
 * How far back the CLI capture-scope fallback looks for a bound recall. The
 * bare-CLI hook resolves the repo scope on every prompt, so a session's real
 * `record_learning` always follows a very recent `SESSION_BUNDLE` recall; 30
 * minutes is generous headroom without reaching back to a stale session.
 */
const CAPTURE_SCOPE_FALLBACK_WINDOW_MS = 30 * 60 * 1000;

/** Most-recent-non-null-wins over rows already ordered newest-first. */
function pickScope(rows: readonly { spaceId: string | null }[]): {
  spaceId: string | null;
} {
  for (const row of rows) {
    if (row.spaceId) return { spaceId: row.spaceId };
  }
  return { spaceId: null };
}

/**
 * Repo identity to the Space that repo is bound to right now.
 *
 * The live read is the point: a retrieval row's `spaceId` is a snapshot of
 * what a recall resolved at the time, while `repoBindingId` is the repo itself.
 * Resolving through the binding means an owner who re-scopes a repo moves every
 * person's next capture, including sessions already open.
 *
 * The newest identified repo wins: one session is in one repo. Returns `null`
 * when no row named a repo, the binding is gone, or it names no Space, and the
 * caller goes on down its own ladder.
 */
async function spaceFromRepoBinding(
  prisma: PrismaClient,
  workspaceId: string,
  rows: readonly { repoBindingId: string | null }[]
): Promise<string | null> {
  const repoBindingId = rows.find((r) => r.repoBindingId)?.repoBindingId;
  if (!repoBindingId) return null;
  const binding = await prisma.repoBinding.findFirst({
    where: { id: repoBindingId, workspaceId },
    select: { spaceId: true },
  });
  return binding?.spaceId ?? null;
}

/**
 * The distinct repos a set of retrieval rows names.
 *
 * `spaceFromRepoBinding` takes the newest row that named a repo. That is
 * right within one session, but rows spanning sessions can come from two live
 * terminals in different repos, each equally current. A split window is the
 * absence of a signal, not a weak one, and the caller needs to be able to tell.
 */
function distinctRepoBindingIds(
  rows: readonly { repoBindingId: string | null }[]
): Set<string> {
  return new Set(
    rows.map((r) => r.repoBindingId).filter((id): id is string => Boolean(id))
  );
}

/**
 * The repo a capture came from, when the rows name exactly one: its origin as
 * bound, for `Convention.originRepoUrl`. Null when they name none or several.
 *
 * Stricter than the Space rungs, on purpose. Two checkouts filed under one
 * Space agree on where a capture is filed but not on which repo it came from,
 * and a rule is delivered only to live sessions on the repo it names
 * (`readNewRules`). A guessed repo would push it into the wrong terminal.
 * Only the Claude Code install writes `x-harbor-origin`, so captures from other
 * clients often have no repo.
 */
async function soleRepoOrigin(
  prisma: PrismaClient,
  workspaceId: string,
  rows: readonly { repoBindingId: string | null }[]
): Promise<string | null> {
  const ids = distinctRepoBindingIds(rows);
  if (ids.size !== 1) return null;
  const binding = await prisma.repoBinding.findFirst({
    where: { id: [...ids][0], workspaceId },
    select: { originUrl: true },
  });
  return binding?.originUrl ?? null;
}

/**
 * Does a split window actually disagree about the answer?
 *
 * Two checkouts bound to the same Space name two `repoBindingId`s and one
 * destination, so this resolves the bindings first and refuses only when the
 * Spaces they name disagree. An unbound repo counts as its own answer, not an
 * abstention: filing under the other repo's Space could be a cross-repo leak.
 * `null` never agrees with a Space.
 *
 * Returns the single agreed `spaceId`, or `null`.
 */
async function agreedSpaceFromBindings(
  prisma: PrismaClient,
  workspaceId: string,
  bindingIds: ReadonlySet<string>
): Promise<string | null> {
  const bindings = await prisma.repoBinding.findMany({
    where: { id: { in: [...bindingIds] }, workspaceId },
    select: { id: true, spaceId: true },
  });
  const byId = new Map(bindings.map((b) => [b.id, b.spaceId]));
  // Read through the ROW's binding ids, not through the query result: a
  // binding that has been deleted, or that belongs to another workspace, is
  // absent from `bindings` and would otherwise vanish from the comparison
  // instead of counting as the distinct "no Space" answer that it is.
  const answers = new Set([...bindingIds].map((id) => byId.get(id) ?? null));
  if (answers.size !== 1) return null;
  return [...answers][0];
}

/**
 * The write-side mirror of recall's scope resolution. A mid-session
 * `record_learning` carries no `originUrl`/`spaceId`, but the session already
 * resolved its repo scope at recall time. Returns that scope (and the repo
 * origin when the rows name exactly one repo), `userId`-scoped, or
 * `{ spaceId: null }` when off, nothing was logged, or on error.
 * Ladder (repo identity resolved live through `RepoBinding.spaceId`):
 *  1. the repo this session named;
 *  2. CLI only (`allowRecentFallback`): the person's recent recalls, only when
 *     they agree on one Space, else `null`;
 *  3. the space a recall resolved, when nothing identified a repo.
 */
export async function resolveSessionCaptureScope(
  prisma: PrismaClient,
  args: {
    workspaceId: string;
    userId: string;
    sessionId: string;
    /**
     * CLI-only. When the exact-session lookup resolves no scope, rejoin on the
     * person's recent bound `SESSION_BUNDLE` recalls. Off for chat, whose
     * exact-session lookup is authoritative, so a workspace-only chat cannot
     * inherit a concurrent CLI session's repo Space.
     */
    allowRecentFallback?: boolean;
  }
): Promise<{ spaceId: string | null; originUrl?: string }> {
  const { workspaceId, userId, sessionId, allowRecentFallback } = args;
  if (!isSessionCaptureEnabled()) return { spaceId: null };
  try {
    // `drainedAt: null` on both reads. Drained rows are kept for numbering and
    // citations, but a capture that scopes to a repo Space instead of the
    // workspace is a capture change, so this read only sees undrained rows.
    const undrained = { drainedAt: null } as const;
    const exactRows = await prisma.sessionRetrievalLog.findMany({
      where: { workspaceId, userId, sessionId, ...undrained },
      orderBy: { occurredAt: 'desc' },
      // The repo column: not what some recall decided, but which repo the caller was
      // in. It is correct on exactly the rows that withhold `spaceId`, since a
      // resolved scope riding a measurement row would re-anchor a capture.
      select: { spaceId: true, repoBindingId: true },
    });

    // A chat's exact-session `spaceId` is a client-stated Space (its picker), so
    // it stays authoritative and is checked first. The CLI's is whatever the
    // ladder resolved. Same column, two provenances.
    if (!allowRecentFallback) {
      const stated = pickScope(exactRows);
      if (stated.spaceId) return stated;
      return {
        spaceId: await spaceFromRepoBinding(prisma, workspaceId, exactRows),
      };
    }

    // Rung 1 - this session said which repo it was in. That repo's binding is
    // the answer, read live.
    const fromSessionRepo = await spaceFromRepoBinding(
      prisma,
      workspaceId,
      exactRows
    );
    if (fromSessionRepo) {
      const originUrl = await soleRepoOrigin(prisma, workspaceId, exactRows);
      return {
        spaceId: fromSessionRepo,
        ...(originUrl ? { originUrl } : {}),
      };
    }

    // Rung 2, CLI fallback: the `record_learning` session id never logged a recall
    // of its own, but the hook did under the Claude Code session_id. Rejoin on the
    // person's most recent recalls, but only when the window agrees on one Space:
    // these rows span sessions, and a person with two terminals open has two live
    // answers, not a newest one. The rows worth finding are the ones that
    // identified a repo, which the hook stamps on every row it writes.
    const recentRows = await prisma.sessionRetrievalLog.findMany({
      where: {
        workspaceId,
        userId,
        source: 'SESSION_BUNDLE',
        occurredAt: {
          gte: new Date(Date.now() - CAPTURE_SCOPE_FALLBACK_WINDOW_MS),
        },
        ...undrained,
      },
      orderBy: { occurredAt: 'desc' },
      select: { spaceId: true, repoBindingId: true },
      take: 20,
    });
    // The split-window refusal returns rather than falling through: rung 3 reads
    // the frozen `spaceId` column off these same rows and would repeat the
    // cross-repo guess. When terminals disagree about the Space, the capture's repo
    // is unknown, and `captureLearning` holds it for review (see its
    // `scopeUnresolved` gate). Several checkouts filed under one Space are not a
    // disagreement (see `agreedSpaceFromBindings`).
    const bindingIds = distinctRepoBindingIds(recentRows);
    if (bindingIds.size > 1) {
      const agreed = await agreedSpaceFromBindings(
        prisma,
        workspaceId,
        bindingIds
      );
      return { spaceId: agreed };
    }

    const fromRecentRepo = await spaceFromRepoBinding(
      prisma,
      workspaceId,
      recentRows
    );
    if (fromRecentRepo) {
      const originUrl = await soleRepoOrigin(prisma, workspaceId, recentRows);
      return { spaceId: fromRecentRepo, ...(originUrl ? { originUrl } : {}) };
    }

    // Rung 3: nothing identified a repo anywhere (hooks not installed, or the repo
    // was never bound). Fall back to the space a recall resolved.
    const resolvedBySession = pickScope(exactRows);
    if (resolvedBySession.spaceId) return resolvedBySession;
    return pickScope(recentRows);
  } catch (err) {
    logger.warn(
      '[session-retrieval] capture-scope read failed (non-blocking)',
      {
        workspaceId,
        sessionId,
        error: err instanceof Error ? err.message : 'unknown',
      }
    );
    return { spaceId: null };
  }
}

// The session-key bridge. The fallback above chooses a Space, where a
// near-miss is survivable; it is not an identity join. The bridge is: the hook
// knows Claude Code's `session_id` and reads the `lrn_` refs the server handed
// back to `record_learning` out of the session's own transcript.

/** Server-minted, so the shape is the whole validation (`lrn_` + base36-ish). */
const LEARNING_REF_PATTERN = /^lrn_[A-Za-z0-9]{1,32}$/;
/**
 * A kept preference's ref: `pref_` + the preference's own id. It rides the
 * same list, since the hook reads both out of `record_learning` results.
 */
const PREFERENCE_REF_PATTERN = /^pref_([A-Za-z0-9]{1,32})$/;
/** Matches the hook's own cap; a longer list is a client that is not ours. */
export const MAX_LEARNING_REFS = 100;

interface SessionBridgeResult {
  /** Captures newly bound to this agent session. */
  stamped: number;
  /** Refs naming more than one chunk in this workspace - REFUSED, not guessed. */
  ambiguous: number;
  /** Refs naming no chunk here: expired, pruned, or another workspace's. */
  unknown: number;
  /** Already bound (a replayed report). Write-once, so these are left alone. */
  alreadyStamped: number;
  /**
   * The caller's own preferences newly bound to this agent session. Kept
   * apart from the four above, which account for the `lrn_` refs only.
   */
  preferencesLinked: number;
}

const EMPTY_BRIDGE: SessionBridgeResult = {
  stamped: 0,
  ambiguous: 0,
  unknown: 0,
  alreadyStamped: 0,
  preferencesLinked: 0,
};

/**
 * Bind this agent session's captures, and the preferences it saved, to the id
 * its recall was logged under.
 *
 * A preference is the person's own and private, so a `pref_` ref binds only a
 * row of `userId`'s: without one, none is bound. It is write-once like a
 * capture, so the session that first saved it keeps it. Never throws.
 */
export async function bridgeSessionCaptures(
  prisma: PrismaClient,
  args: {
    workspaceId: string;
    /** The AGENT-side key - Claude Code's `session_id`. */
    sessionId: string;
    learningRefs: readonly string[];
    /** The reporting person. Only their own preferences are bound. */
    userId?: string;
  }
): Promise<SessionBridgeResult> {
  const [captures, preferencesLinked] = await Promise.all([
    bridgeCaptureRefs(prisma, args),
    bridgePreferenceRefs(prisma, args),
  ]);
  return { ...captures, preferencesLinked };
}

/** Bind the preferences named by `pref_` refs. The count bound; 0 on failure. */
async function bridgePreferenceRefs(
  prisma: PrismaClient,
  args: {
    workspaceId: string;
    sessionId: string;
    learningRefs: readonly string[];
    userId?: string;
  }
): Promise<number> {
  const { workspaceId, sessionId, userId } = args;
  if (!userId) return 0;
  const ids = [
    ...new Set(
      args.learningRefs
        .map((ref) => PREFERENCE_REF_PATTERN.exec(ref)?.[1])
        .filter((id): id is string => id !== undefined)
    ),
  ].slice(0, MAX_LEARNING_REFS);
  if (ids.length === 0) return 0;
  try {
    const { count } = await prisma.personalPreference.updateMany({
      where: { workspaceId, userId, id: { in: ids }, agentSessionId: null },
      data: { agentSessionId: sessionId },
    });
    return count;
  } catch (err) {
    logger.warn('[session-retrieval] preference bridge failed (non-blocking)', {
      workspaceId,
      sessionId,
      error: err instanceof Error ? err.message : 'unknown',
    });
    return 0;
  }
}

/**
 * Bind this agent session's captures to the id its recall was logged under.
 *
 * Per chunk, not per session pair: `Mcp-Session-Id` identifies a connection,
 * not a session. Ambiguity is refused: `shortId` is unique per `(workspaceId,
 * sourceSessionId)`, so two chunks can answer to one ref, and picking one would
 * bridge a session onto a learning it never recorded.
 *
 * Write-once: `agentSessionId: null` in the update predicate means a racing
 * second report stamps nothing. Never throws.
 */
async function bridgeCaptureRefs(
  prisma: PrismaClient,
  args: {
    workspaceId: string;
    sessionId: string;
    learningRefs: readonly string[];
  }
): Promise<Omit<SessionBridgeResult, 'preferencesLinked'>> {
  const { workspaceId, sessionId } = args;
  const refs = [...new Set(args.learningRefs)]
    .filter((ref) => LEARNING_REF_PATTERN.test(ref))
    .slice(0, MAX_LEARNING_REFS);
  if (refs.length === 0) return EMPTY_BRIDGE;

  try {
    const rows = await prisma.stagedMemoryChunk.findMany({
      where: { workspaceId, shortId: { in: refs } },
      select: { id: true, shortId: true, agentSessionId: true },
    });

    const byRef = new Map<string, typeof rows>();
    for (const row of rows) {
      if (!row.shortId) continue;
      byRef.set(row.shortId, [...(byRef.get(row.shortId) ?? []), row]);
    }

    const result: SessionBridgeResult = { ...EMPTY_BRIDGE };
    const toStamp: string[] = [];
    for (const ref of refs) {
      const matches = byRef.get(ref) ?? [];
      if (matches.length === 0) {
        result.unknown += 1;
      } else if (matches.length > 1) {
        result.ambiguous += 1;
      } else if (matches[0].agentSessionId !== null) {
        result.alreadyStamped += 1;
      } else {
        toStamp.push(matches[0].id);
      }
    }

    if (toStamp.length > 0) {
      const updated = await prisma.stagedMemoryChunk.updateMany({
        where: { id: { in: toStamp }, workspaceId, agentSessionId: null },
        data: { agentSessionId: sessionId },
      });
      result.stamped = updated.count;
      // A row that lost the race was stamped by the concurrent report, not
      // dropped - count it where it belongs rather than letting the numbers
      // silently fail to add up to `refs.length`.
      result.alreadyStamped += toStamp.length - updated.count;
    }

    // Every drop path increments something. A bridge that quietly
    // refuses everything is indistinguishable from one that works.
    if (result.stamped > 0) counter('kg.session.bridged', { workspaceId });
    if (result.ambiguous > 0)
      counter('kg.session.bridge_refused', { reason: 'ambiguous' });
    if (result.unknown > 0)
      counter('kg.session.bridge_refused', { reason: 'unknown_ref' });

    return result;
  } catch (err) {
    logger.warn('[session-retrieval] capture bridge failed (non-blocking)', {
      workspaceId,
      sessionId,
      error: err instanceof Error ? err.message : 'unknown',
    });
    return EMPTY_BRIDGE;
  }
}

/**
 * Age-based GC: drop rows older than `olderThanDays`. Wired into a nightly job.
 * Returns the deleted count for logging.
 *
 * This is the table's only deleter, since the drain stamps `drainedAt` rather
 * than deleting. It is age-based, not `drainedAt`-based: a drained row is still
 * the session's numbering ledger, and a session outlives its first close.
 */
export async function pruneStaleSessionRetrievals(
  prisma: PrismaClient,
  olderThanDays = 7
): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
  try {
    const { count } = await prisma.sessionRetrievalLog.deleteMany({
      where: { occurredAt: { lt: cutoff } },
    });
    return count;
  } catch (err) {
    logger.warn('[session-retrieval] prune failed (non-blocking)', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    return 0;
  }
}
