// Chat-source memory staging tier.
//
// Claude records learnings mid-session via the `harbor_record_learning` MCP
// tool. Task-bound chats batch-suggest on DONE; free chats require an explicit
// Suggest click. Each suggestion creates a PENDING `Recommendation` that the
// person reviews at `/context`. Rows with `kind=NULL` are chat extractions that
// land here on session close and stay private to their session until promoted.
//
// Suggestion columns: `suggestedAt` (when the Recommendation was created),
// `suggestMode` ('task_done' | 'user_confirm' | 'corroboration' | 'auto_insert')
// and `recommendationId` (FK into `Recommendation`).

import { createHash } from 'node:crypto';

import {
  type AtomDomainClass,
  ConflictDecider,
  ConflictResolution,
  ContextAction,
  ContextEntityType,
  ContextScopeLevel,
  ConventionStatus,
  LearningKind,
  RecommendationStatus,
  RecommendationType,
  type StagedMemoryChunk,
} from '@prisma/client';

import { visibleSpaceIds, visibleScopeArms } from '@/lib/authz/knowledge-scope';
import { MAX_LEARNING_BODY_CHARS } from '@/lib/constants/learning-body';
import { CONNECTOR_SESSION_PREFIX } from '@/lib/constants/source-session';
import type { CaptureEvidence } from '@/lib/kg/capture-evidence';
import type { HoldReason } from '@/lib/kg/capture-policy';
import { isRestatement } from '@/lib/kg/capture-restatement';
import {
  STORED_FACTS_FILE_NAME,
  STORED_SHARED_MEMORY_DIR,
  STORED_SHARED_SCOPE,
} from '@/lib/kg/stored-values';
import { KG_LIMITS } from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';
import { redactSecretsInString } from '@/lib/utils/secret-patterns';
import { findBestMatch } from '@/lib/utils/string-similarity';
import { AppError } from '@/middleware/error-handler';

import { BaseService } from './base.service';
import { sourceTypeForSession, sourceUrlForCapture } from './capture-origin';
import { auditFieldsConvention } from './context-event.service';
import { containsPhrase, isSpecificPhrase } from './replaces-target';
import { serviceRegistry } from './service-registry';

const DEFAULT_TTL_DAYS = 30;
// The learning-body ceiling, shared with the approve/create validators so a
// learning this path accepts cannot be one the write path then rejects.
const MAX_CONTENT_CHARS = MAX_LEARNING_BODY_CHARS;

// Tier A: the `suggestMode` stamped on a chunk once its learning has
// been auto-inserted into the recorder's own memory (no human Approve). It is
// the row-level signal the session sidebar reads (via `listForSession`) to tell
// an auto-insert apart from a human approval: both otherwise carry
// `suggestedAt` + `recommendationId`. It also segments the `byApproveMode`
// capture-stats split: counted as `approved` but never as `humanApproved`.
export const AUTO_INSERT_SUGGEST_MODE = 'auto_insert';

// Undo of an approved auto-insert goes through the ordinary archive path, which
// is permission-checked: an auto-inserted rule is served to the whole workspace,
// so an author-only bypass would let one person revoke a rule others depend on.

/** 2-decimal round for rate metrics (diff-stable, avoids float noise). */
const round2 = (value: number): number => Math.round(value * 100) / 100;

// Frontmatter shape matches addFrontmatter() in mcp-proxy.controller.ts so the
// version/updatedBy tracking stays in lockstep across both write paths.
const FRONTMATTER_REGEX = /^---\s*\n[\s\S]*?\n---\s*\n?/;

type StagingPromoteMode = 'user' | 'corroboration';
/**
 * `repeat`: the capture restated a rule that is
 * live (the sensor's close DUPLICATE), so the live rule was reinforced and the
 * staged row was dropped rather than queued beside it.
 */
type StagingDiscardMode = 'user' | 'expired' | 'repeat';

// We expose the full Prisma row to callers - the V1 manually-typed alias
// drifted from schema reality the moment columns were added. Use Prisma's
// generated type so new fields show up automatically.
export type StagedChunkRecord = StagedMemoryChunk;

// V2 - Recorded-learning input from the MCP `record_learning` tool.
// `identity` is the auth context the proxy resolved; the service re-validates
// any client-supplied `spaceId` against `identity.workspaceId` so a renderer
// compromise can't smuggle in a foreign-workspace Space.
export interface RecordLearningInput {
  workspaceId: string;
  sessionId: string;
  userId?: string;
  kind: LearningKind;
  content: string;
  evidence?: CaptureEvidence;
  spaceId?: string;
  /**
   * Which function this rule serves, stated by whoever recorded it.
   *
   * Optional, and `undefined` must stay `undefined` all the way to the
   * column. A default here would make an unwritten field read downstream as a
   * decision. A caller that does not know
   * says nothing, and the rule renders as `unknown`.
   */
  domain?: AtomDomainClass;
  /**
   * The repo this capture's file references are relative to, already
   * normalized by the caller.
   *
   * Same contract as `domain`: `undefined` stays `undefined` all the way to
   * the column, because NULL means *nobody established the origin* and reading
   * it as *not this repo* is the exact defect this column exists to remove.
   */
  originRepoUrl?: string;
  /**
   * The capture must wait for a person, so an emergence cluster it completes is
   * not auto-promoted: the rec stays PENDING at /review. Emergence itself still
   * fires. The caller that decides it is `captureLearning`
   * (`CaptureLearningParams.holdForReview`).
   */
  holdForReview?: boolean;
  /**
   * Why `holdForReview` is set, for the emergence proposal's row.
   */
  holdReason?: HoldReason;
  /**
   * When the fact stops being true, already resolved by
   * `captureLearning`. The fan-out hands it to the Recommendation as
   * `expiresAt`, which the approve paths copy onto the rule. NULL = none named.
   */
  validUntil?: Date | null;
}

// Outcome of `recordLearning`. Most records `stage` a chunk (a new row, or the
// existing row when a same-session repeat dedupes). The capture "anchor
// guard" adds the `reinforced` outcome: the content restated a rule that is
// already LIVE, so we reinforced the matched atom and created NO staged row.
type RecordLearningOutcome =
  | { status: 'staged'; chunk: StagedChunkRecord }
  | { status: 'reinforced'; atomId: string; atomBody: string };

// The capture-scope ladder is Workspace > Space (Space).
export type ConventionScope =
  | { level: 'workspace' }
  | { level: 'space'; spaceId: string };

/**
 * A scope written before the Project to Space rename: `pendingScope` rows and
 * released MCP clients still say `{ level: 'project', projectId }`. Anything
 * else comes back as it was, for the caller to validate.
 */
export function withSpaceScopeNames(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const obj = value as Record<string, unknown>;
  if (obj.level !== 'project') return value;
  return { level: 'space', spaceId: obj.spaceId ?? obj.projectId };
}

export interface RevokeLearningResult {
  ok: boolean;
  id?: string;
  alreadyRevoked?: boolean;
  contentMatched?: boolean;
  /** The live auto-inserted atom was archived along with the row. */
  reversed?: boolean;
  /**
   * `shared_proposal`: the row's proposal is PENDING and others stand
   * behind it, and the caller passed no `knowledge.publish` check.
   */
  error?: 'not_found' | 'ambiguous' | 'already_promoted' | 'shared_proposal';
  similar?: StagedChunkRecord[];
  candidates?: StagedChunkRecord[];
  recommendationId?: string;
  /**
   * With `already_promoted`: whether the workspace's capture policy put
   * it live (true) or a reviewer approved it (false). The two need different
   * sentences: one names a permission, the other names a person.
   */
  autoApproved?: boolean;
}

/**
 * One of the caller's own rules, found outside the session a revoke ran in.
 * A `capture` is revoked the way the session tool revokes one, in the session
 * that recorded it. A `written` rule has no capture of theirs behind
 * it (they wrote it on the Knowledge page), so it is retired the way that page
 * retires it.
 */
export type OwnRuleMatch =
  | { kind: 'capture'; chunk: StagedChunkRecord }
  | {
      kind: 'written';
      entityType: 'CONVENTION' | 'FACT';
      id: string;
      body: string;
    };

/** Enough to tell one match from several, and to list them. */
const OWN_RULE_MATCH_LIMIT = 6;

/**
 * How many of the caller's captures a lookup reads before it dedupes them by
 * proposal. A rule said again in several sessions has a capture in each, so a
 * `take` of {@link OWN_RULE_MATCH_LIMIT} could see six copies of one rule and
 * call it the only match.
 */
const OWN_RULE_SCAN_LIMIT = 200;

/** What an author's take-back reads off the live rule. */
const TAKE_BACK_SELECT = {
  id: true,
  autoApproved: true,
  lastReviewedAt: true,
  recommendationId: true,
  scopeLevel: true,
  spaceId: true,
  spaceIds: true,
} as const;

interface TakeBackRule {
  id: string;
  autoApproved: boolean;
  lastReviewedAt: Date | null;
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
  spaceIds: string[];
}

interface SuggestResult {
  suggested: StagedChunkRecord[];
  recommendationIds: string[];
}

// Capture scoreboard. The authoritative gating counters, computed as a
// direct aggregate over StagedMemoryChunk (see `getCaptureStats`). The four
// terminal states partition `captured` exactly.
export interface CaptureStats {
  /** Trailing window covered, in ms; null, so all-time. */
  windowMs: number | null;
  /** Learnings recorded (staged rows) in the window. */
  captured: number;
  /** `captured` sliced by trigger kind; legacy `kind=NULL` rows fold to `LEGACY`. */
  byKind: Record<string, number>;
  /** Distinct source sessions that recorded ≥1 learning. */
  sessions: number;
  /** captured / sessions (0 when no sessions), 2dp. */
  capturesPerSession: number;
  /** Reached a live Recommendation and not later revoked. */
  approved: number;
  /** `approved` split by who approved it: human (`user_confirm`) vs auto. */
  byApproveMode: { human: number; auto: number };
  /** User-dismissed, revoked, or suppressed by a reviewer's earlier dismissal. */
  dismissed: number;
  /** Auto-archived past TTL. */
  expired: number;
  /** Folded into the live rule it restated. */
  repeat: number;
  /** Still open - neither suggested nor discarded. */
  pending: number;
  /** approved + dismissed + expired + repeat. */
  resolved: number;
  /** approved / resolved - the precision floor (target ≥~0.40); null until anything resolves. 2dp. */
  approveRate: number | null;
}

// In-memory rate-limit for `record_learning`. Per (workspaceId, sessionId)
// pair. 30 records per minute is a soft cap - well above any human pace,
// well below a runaway loop. Keyed map; entries self-prune when their window
// expires on the next access for that key.
const RECORD_RATE_LIMIT = 30;
const RECORD_RATE_WINDOW_MS = 60_000;
const recordRateBuckets = new Map<string, number[]>();

// Capture "anchor guard": the live-atom dedup-vs-reinforce branch. On by
// default; `KG_CAPTURE_DEDUPE_ENABLED=false` disables it (kill-switch).
// Read per-call so tests (and a flip) take effect without re-importing. The
// Levenshtein-similarity bar defaults to the KG_LIMITS knob.
function captureDedupeEnabled(): boolean {
  return process.env.KG_CAPTURE_DEDUPE_ENABLED !== 'false';
}
/** Exported so the connector gate's PENDING-sibling check shares the one knob. */
export function captureDedupeThreshold(): number {
  const raw = Number(process.env.KG_CAPTURE_DEDUPE_SIMILARITY);
  return Number.isFinite(raw) && raw > 0 && raw <= 1
    ? raw
    : KG_LIMITS.CAPTURE_DEDUPE_SIMILARITY;
}

export class StagingService extends BaseService {
  async discardChunk(args: {
    id: string;
    workspaceId: string;
    mode: StagingDiscardMode;
  }): Promise<StagedChunkRecord> {
    const existing = await this.requireOpenChunk(args.id, args.workspaceId);
    return this.prisma.stagedMemoryChunk.update({
      where: { id: existing.id },
      data: {
        discardedAt: new Date(),
        discardMode: args.mode,
      },
    });
  }

  /**
   * Tier A: stamp a just-auto-inserted chunk `auto_insert`, so it reads
   * "Auto-added" rather than a human "Approved". The chunk was already fanned
   * out and its recommendation approved by `autoPromoteLearning`.
   * Workspace-scoped; returns the updated chunk, or null if nothing matched.
   */
  async markChunkAutoInserted(args: {
    id: string;
    workspaceId: string;
  }): Promise<StagedChunkRecord | null> {
    const result = await this.prisma.stagedMemoryChunk.updateMany({
      // Only stamp a row that was actually fanned out + approved (suggestedAt set).
      // Guards the auto_insert contract so a non-promoted row can't be handed a
      // phantom "Auto-added" status + author-Undo that no-ops against the live atom.
      where: {
        id: args.id,
        workspaceId: args.workspaceId,
        suggestedAt: { not: null },
      },
      data: { suggestMode: AUTO_INSERT_SUGGEST_MODE },
    });
    if (result.count === 0) return null;
    const updated = await this.prisma.stagedMemoryChunk.findUnique({
      where: { id: args.id },
    });
    return updated;
  }

  /**
   * Promote a staged chunk into the workspace memory file at the same
   * `(scope, fileName)` it was extracted for. The merged file is written back
   * through `memoryWriteService.appendMemory` so the existing Fact +
   * KG-atom side effects fire exactly as if a human had typed the chunk
   * themselves.
   *
   * Returns the staged row with `suggestedAt` / `suggestMode` set; the caller
   * uses `.recommendationId` to wire telemetry and audit history.
   */
  async promoteChunk(args: {
    id: string;
    workspaceId: string;
    userId: string;
    mode: StagingPromoteMode;
    corroboratedByAtomId?: string;
    /**
     * Optional content the user edited in the audit panel before promoting.
     * When absent we promote the chunk verbatim.
     */
    contentOverride?: string;
  }): Promise<StagedChunkRecord> {
    const existing = await this.requireOpenChunk(args.id, args.workspaceId);
    const content = (args.contentOverride ?? existing.content).trim();
    if (!content) {
      throw new AppError('promoted content cannot be empty', 400);
    }

    // Merge into the existing workspace memory file and re-write it. This is the
    // only writer of the memory-file layout.
    await this.mergeIntoMemoryFile({
      workspaceId: existing.workspaceId,
      userId: args.userId,
      scope: existing.scope as
        | 'codebase'
        | 'personal'
        | typeof STORED_SHARED_SCOPE,
      fileName: existing.fileName,
      spaceId: existing.spaceId,
      chunkContent: content,
    });

    return this.prisma.stagedMemoryChunk.update({
      where: { id: existing.id },
      data: {
        suggestedAt: new Date(),
        suggestMode: args.mode,
        corroboratedByAtomId: args.corroboratedByAtomId ?? null,
        // KG atom id is derived from filePath + chunkIndex inside the manifest;
        // we record it best-effort via metrics, not as a hard reference, so
        // that schema stays stable when atom id derivation evolves.
      },
    });
  }

  private async mergeIntoMemoryFile(args: {
    workspaceId: string;
    userId: string;
    scope: 'codebase' | 'personal' | typeof STORED_SHARED_SCOPE;
    fileName: string;
    spaceId: string | null;
    chunkContent: string;
  }): Promise<void> {
    if (args.scope === 'codebase') {
      // Codebase scope requires a repoSlug, which a chat session does not
      // carry (chats default to the shared scope or scope=personal), so a
      // codebase-scoped staged chunk is refused.
      throw new AppError(
        'codebase-scoped staged chunks are not yet supported',
        400
      );
    }

    const objectStorage = serviceRegistry.getObjectStorage();
    const prefix = this.buildMemoryPrefix(
      args.workspaceId,
      args.scope,
      args.userId,
      args.spaceId
    );
    const key = `${prefix}${args.fileName}`;

    let existingBody = '';
    let currentVersion = 0;
    try {
      const buf = await objectStorage.downloadFile(key);
      existingBody = buf.toString('utf-8');
      currentVersion = extractVersionFromContent(existingBody);
    } catch {
      // First write - no existing file, nothing to back up.
    }

    if (existingBody) {
      const backupKey = `${key}.v${currentVersion || 1}`;
      try {
        await objectStorage.copyFile({
          sourceKey: key,
          destinationKey: backupKey,
        });
      } catch (err) {
        logger.warn('[staging] backup copy failed (non-blocking)', {
          key,
          backupKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const bodyWithoutFrontmatter = existingBody.replace(FRONTMATTER_REGEX, '');
    const trimmedExisting = bodyWithoutFrontmatter.trim();
    const merged = trimmedExisting
      ? `${trimmedExisting}\n\n${args.chunkContent}\n`
      : `${args.chunkContent}\n`;

    const newVersion = currentVersion + 1;
    const contentWithFrontmatter = addFrontmatter(
      merged,
      args.userId,
      newVersion
    );

    await objectStorage.uploadFile({
      key,
      body: Buffer.from(contentWithFrontmatter, 'utf-8'),
      contentType: 'text/markdown',
    });

    // The KG hook for shared-scope writes (inherited from the deleted
    // memoryWriteProxy): best-effort, non-blocking, errors are logged but
    // don't fail the promote.
    if (args.scope === STORED_SHARED_SCOPE) {
      void (async () => {
        try {
          let resolvedScopeLevel: 'WORKSPACE' | 'PROJECT' = 'WORKSPACE';
          let resolvedSpaceId: string | undefined;
          if (args.spaceId) {
            const chain = await serviceRegistry
              .getContextScopingService()
              .resolveScopeChain(args.workspaceId, args.spaceId);
            resolvedScopeLevel = 'PROJECT';
            resolvedSpaceId = chain.spaceId ?? undefined;
          }
          await serviceRegistry
            .getKnowledgeGraphService()
            .upsertMemoryChunkAtoms({
              workspaceId: args.workspaceId,
              scope: args.scope,
              fileName: args.fileName,
              content: merged,
              filePath: key,
              scopeLevel: resolvedScopeLevel,
              spaceId: resolvedSpaceId,
            });
        } catch (err) {
          logger.warn('[staging] KG memory-chunk hook failed (non-blocking)', {
            workspaceId: args.workspaceId,
            scope: args.scope,
            fileName: args.fileName,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();
    }
  }

  // The `{ws}/memory/…` tree. Sibling of `KG_STORE_PATHS` (lib/types/knowledge-graph.ts).
  // The literal prefixes matter beyond storage: `lib/kg/reality-signal.ts`
  // classifies an atom by whether its path starts with the shared memory folder or
  // `memory/codebases/`. The shared tree is keyed by space.
  private buildMemoryPrefix(
    workspaceId: string,
    scope: 'personal' | typeof STORED_SHARED_SCOPE,
    userId: string,
    spaceId: string | null
  ): string {
    if (scope === 'personal')
      return `${workspaceId}/memory/personal/${userId}/`;
    return spaceId
      ? `${workspaceId}/${STORED_SHARED_MEMORY_DIR}projects/${spaceId}/`
      : `${workspaceId}/${STORED_SHARED_MEMORY_DIR}`;
  }

  /**
   * The chunks the nightly corroboration job may promote on its own: staged by
   * an agent session, not yet suggested, not discarded, not expired.
   *
   * A connector chunk is never one of them: the connector gate raises a PENDING
   * Recommendation for it without stamping `suggestedAt`, so it would look
   * undecided here. Review resolves a connector chunk; corroboration does not.
   */
  async listUnresolved(now: Date = new Date()): Promise<StagedChunkRecord[]> {
    return this.prisma.stagedMemoryChunk.findMany({
      where: {
        suggestedAt: null,
        discardedAt: null,
        expiresAt: { gt: now },
        NOT: { sourceSessionId: { startsWith: CONNECTOR_SESSION_PREFIX } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async expireOldChunks(now: Date = new Date()): Promise<number> {
    const result = await this.prisma.stagedMemoryChunk.updateMany({
      where: {
        suggestedAt: null,
        discardedAt: null,
        expiresAt: { lt: now },
      },
      data: {
        discardedAt: now,
        discardMode: 'expired',
      },
    });
    return result.count;
  }

  /**
   * The capture scoreboard: a direct aggregate over `StagedMemoryChunk`, which
   * records the capture lifecycle as columns. The five terminal states are
   * exclusive and exhaustive: dismissed (discardMode user, revoked or
   * suppressed), expired, repeat, approved (suggested and not later discarded)
   * and pending.
   *
   * `approveRate = approved / (approved + dismissed + expired + repeat)`: of the
   * captures that reached a decision, how many the workspace kept. `byApproveMode`
   * separates human approvals (`user_confirm`) from auto-posts (`task_done`,
   * `corroboration`). `windowMs` omitted means all-time.
   */
  async getCaptureStats(args: {
    workspaceId: string;
    windowMs?: number;
    now?: Date;
  }): Promise<CaptureStats> {
    const { workspaceId } = args;
    const now = args.now ?? new Date();
    const createdAt =
      args.windowMs !== undefined
        ? { gte: new Date(now.getTime() - args.windowMs) }
        : undefined;
    const base = { workspaceId, ...(createdAt ? { createdAt } : {}) };

    const [
      byKindRows,
      sessionRows,
      approveModeRows,
      dismissed,
      expired,
      repeat,
    ] = await Promise.all([
      this.prisma.stagedMemoryChunk.groupBy({
        by: ['kind'],
        where: base,
        _count: true,
      }),
      this.prisma.stagedMemoryChunk.groupBy({
        by: ['sourceSessionId'],
        where: base,
        _count: true,
      }),
      // Approved = suggested AND not later discarded (revoke sets discardedAt).
      this.prisma.stagedMemoryChunk.groupBy({
        by: ['suggestMode'],
        where: { ...base, suggestedAt: { not: null }, discardedAt: null },
        _count: true,
      }),
      this.prisma.stagedMemoryChunk.count({
        where: {
          ...base,
          discardMode: { in: ['user', 'revoked', 'suppressed'] },
        },
      }),
      this.prisma.stagedMemoryChunk.count({
        where: { ...base, discardMode: 'expired' },
      }),
      this.prisma.stagedMemoryChunk.count({
        where: { ...base, discardMode: 'repeat' },
      }),
    ]);

    const byKind: Record<string, number> = {};
    let captured = 0;
    for (const row of byKindRows) {
      const count = row._count;
      captured += count;
      byKind[row.kind ?? 'LEGACY'] = count;
    }

    let approved = 0;
    let humanApproved = 0;
    for (const row of approveModeRows) {
      const count = row._count;
      approved += count;
      if (row.suggestMode === 'user_confirm') humanApproved += count;
    }

    const sessions = sessionRows.length;
    const resolved = approved + dismissed + expired + repeat;
    const pending = captured - resolved;

    return {
      windowMs: args.windowMs ?? null,
      captured,
      byKind,
      sessions,
      capturesPerSession: sessions === 0 ? 0 : round2(captured / sessions),
      approved,
      byApproveMode: { human: humanApproved, auto: approved - humanApproved },
      dismissed,
      expired,
      repeat,
      pending,
      resolved,
      approveRate: resolved === 0 ? null : round2(approved / resolved),
    };
  }

  private async requireOpenChunk(
    id: string,
    workspaceId: string
  ): Promise<StagedChunkRecord> {
    const existing = await this.prisma.stagedMemoryChunk.findFirst({
      where: { id, workspaceId },
    });
    if (!existing) {
      throw new AppError('Staged chunk not found', 404);
    }
    if (existing.suggestedAt) {
      throw new AppError('Staged chunk already promoted', 409);
    }
    if (existing.discardedAt) {
      throw new AppError('Staged chunk already discarded', 409);
    }
    return existing;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Claude-driven recording + Recommendation queue suggest.
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Record a learning Claude noticed mid-session. Generates a sticky
   * `lrn_xxxx` short id, dedupes against same-session repeats, and rate-
   * limits per (workspaceId, sessionId) so a runaway loop can't pollute the
   * staging table.
   *
   * Returns the row (including `shortId`) - the MCP tool surfaces this id in
   * its text response so Claude can revoke later by name.
   */
  async recordLearning(
    raw: RecordLearningInput
  ): Promise<RecordLearningOutcome> {
    const input = withoutSecrets(raw);
    validateRecordLearningInput(input);
    enforceRecordRateLimit(input.workspaceId, input.sessionId);

    if (input.spaceId) {
      const space = await this.prisma.space.findFirst({
        where: { id: input.spaceId, workspaceId: input.workspaceId },
        select: { id: true },
      });
      if (!space) {
        throw new AppError('spaceId not in workspace', 403);
      }
    }

    const dedupeHash = normalizeForDedupe(input.content);
    const recent = await this.prisma.stagedMemoryChunk.findFirst({
      where: {
        workspaceId: input.workspaceId,
        sourceSessionId: input.sessionId,
        discardedAt: null,
      },
      orderBy: { createdAt: 'desc' },
      take: 1,
    });
    if (recent && normalizeForDedupe(recent.content) === dedupeHash) {
      return { status: 'staged', chunk: recent };
    }

    // Capture "anchor guard": a learning that restates a live atom reinforces it
    // and stages nothing, so capture volume cannot flood the corpus. A mere
    // character-distance match is not enough ("Never run X" scores 0.927 against
    // "Always run X"), so `isRestatement` is the second gate; anything that
    // changes a rule falls through to the contradiction router below. Fail-open.
    // Off only when `KG_CAPTURE_DEDUPE_ENABLED=false`.
    if (captureDedupeEnabled()) {
      try {
        const kg = serviceRegistry.getKnowledgeGraphService();
        const liveAtoms = await kg.listLiveKnowledgeAtomsForWorkspace(
          input.workspaceId
        );
        const match = findBestMatch(
          input.content,
          liveAtoms,
          captureDedupeThreshold()
        );
        if (match && !isRestatement(match.body, input.content)) {
          logger.info(
            '[staging] record_learning is close to a live atom but CHANGES it: staging it instead',
            {
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              kind: input.kind,
              nearAtomId: match.id,
            }
          );
        } else if (
          match &&
          !(await this.atomSourceIsActive(input.workspaceId, match.id))
        ) {
          logger.info(
            '[staging] record_learning restates a rule archived since its atom was read: staging it instead',
            {
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              kind: input.kind,
              nearAtomId: match.id,
            }
          );
        } else if (match) {
          const matched = liveAtoms.find((a) => a.id === match.id);
          await kg.reinforceFromCaptureDedupe({
            workspaceId: input.workspaceId,
            spaceId: matched?.spaceId ?? undefined,
            atomIds: [match.id],
          });
          logger.info(
            '[staging] record_learning matched a live atom: reinforced, no staged row',
            {
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              kind: input.kind,
              matchedAtomId: match.id,
            }
          );
          return {
            status: 'reinforced',
            atomId: match.id,
            atomBody: match.body,
          };
        }
      } catch (err) {
        logger.warn(
          '[staging] live-atom dedup check failed (non-blocking, fail-open)',
          {
            workspaceId: input.workspaceId,
            error: err instanceof Error ? err.message : String(err),
          }
        );
      }
    }

    // kind→staging-scope/file mapping for the new flow. CONVENTION rows leave
    // scope/fileName empty-string sentinels - they don't write to a memory
    // file directly; they suggest a `Convention` row at approve-time.
    const { scope, fileName } = stagingTargetForKind(input.kind);

    const expiresAt = new Date(
      Date.now() + DEFAULT_TTL_DAYS * 24 * 60 * 60 * 1000
    );

    // Generate a short id with retry-on-collision against the
    // (workspaceId, sourceSessionId, shortId) unique constraint. Four hex
    // chars per try = 1-in-65k base collision, so even on a busy session
    // we're virtually guaranteed to hit on attempt 1 or 2.
    for (let attempt = 0; attempt < 5; attempt++) {
      const shortId = generateShortId();
      try {
        const row = await this.prisma.stagedMemoryChunk.create({
          data: {
            workspaceId: input.workspaceId,
            sourceSessionId: input.sessionId,
            scope,
            fileName,
            content: input.content,
            expiresAt,
            kind: input.kind,
            spaceId: input.spaceId ?? null,
            evidence: (input.evidence ?? null) as never,
            // Held on the chunk because a capture can sit staged for
            // hours before anyone fans it out, and `suggestSelected` is where it
            // becomes a Recommendation. `?? null` is the absence, not a default.
            domain: input.domain ?? null,
            // The origin, on the chunk for the same reason: this is the only
            // moment anything knows it.
            originRepoUrl: input.originRepoUrl ?? null,
            // Persist the capturing user on every kind: the auto-insert path
            // keys on `row.userId` for the FK-safe author it attributes the
            // promoted atom to. `deriveConventionTags` gates the `scope:user`
            // tag on PREFERENCE only, so shared kinds stay workspace-scoped.
            userId: input.userId ?? null,
            // The rule's end date, held until the fan-out. Not the
            // `expiresAt` above, which is this staging row's own TTL.
            validUntil: input.validUntil ?? null,
            shortId,
          },
        });

        return { status: 'staged', chunk: row };
      } catch (err) {
        // Re-throw anything that isn't a unique-constraint hit on shortId.
        if (!isShortIdCollision(err)) throw err;
      }
    }
    throw new AppError(
      'failed to allocate unique shortId after 5 attempts',
      500
    );
  }

  /**
   * The row a revoke names, by `id`/`shortId` or by `contentMatch`, among the
   * caller's own rows in that session. Mutates nothing: the MCP proxy reads the
   * row's proposal from it before deciding whether to require
   * `knowledge.publish`, and `revokeLearning` acts on the same answer.
   *
   * Security: `userId` is the whole
   * point. This matched on the session id alone, so any session id was
   * a handle on its captures, and the refusal's `similar` list read their
   * session back to whoever asked.
   */
  async findRevocationTarget(args: {
    workspaceId: string;
    sessionId: string;
    userId: string;
    id?: string;
    contentMatch?: string;
  }): Promise<
    { target: StagedChunkRecord } | { refusal: RevokeLearningResult }
  > {
    const session = {
      workspaceId: args.workspaceId,
      sessionId: args.sessionId,
      userId: args.userId,
    };
    if (args.id) {
      const target = await this.prisma.stagedMemoryChunk.findFirst({
        where: {
          OR: [{ id: args.id }, { shortId: args.id }],
          sourceSessionId: args.sessionId,
          workspaceId: args.workspaceId,
          userId: args.userId,
        },
      });
      if (target) return { target };
      const similar = await this.listForSession(session);
      return { refusal: { ok: false, error: 'not_found', similar } };
    }
    if (!args.contentMatch) {
      throw new AppError('id or contentMatch required', 400);
    }
    const needle = args.contentMatch.toLowerCase();
    const rows = await this.listForSession(session);
    const hits = rows.filter((r) => r.content.toLowerCase().includes(needle));
    if (hits.length === 0) {
      return { refusal: { ok: false, error: 'not_found', similar: rows } };
    }
    if (hits.length > 1) {
      return { refusal: { ok: false, error: 'ambiguous', candidates: hits } };
    }
    return { target: hits[0] };
  }

  /**
   * The caller's own rules in every session, for a revoke the session lookup
   * missed (the session may have been resumed or compacted).
   *
   * Own means: a capture by its recorder (`userId`), a live rule or memory by
   * its capture's recorder (`originatorId`), or by its
   * creator when it came from none (`createdById`). Matched by id (a row's own,
   * its `lrn_` short id, or its proposal's) or by literal `contentMatch`, which
   * must be specific ({@link isSpecificPhrase}). A live rule that a capture of
   * theirs became is returned as that capture. Mutates nothing; at most
   * {@link OWN_RULE_MATCH_LIMIT} matches.
   */
  async findOwnRules(args: {
    workspaceId: string;
    userId: string;
    id?: string;
    contentMatch?: string;
  }): Promise<OwnRuleMatch[]> {
    const { workspaceId, userId } = args;
    const text = (args.contentMatch ?? '').trim();
    if (!args.id && !isSpecificPhrase(text)) return [];
    const contains = containsPhrase(text);
    const captures = await this.prisma.stagedMemoryChunk.findMany({
      where: {
        workspaceId,
        userId,
        // By id, a revoked row still answers (and says it already was); by
        // text, only what is still standing, or an old revoke reads as a
        // second match.
        ...(args.id
          ? {
              OR: [
                { id: args.id },
                { shortId: args.id },
                { recommendationId: args.id },
              ],
            }
          : { discardedAt: null, content: contains }),
      },
      orderBy: { createdAt: 'desc' },
      // Deduped below, then cut to OWN_RULE_MATCH_LIMIT.
      take: OWN_RULE_SCAN_LIMIT,
    });

    const authored = {
      OR: [
        { recommendation: { originatorId: userId } },
        { recommendationId: null, createdById: userId, authorIdentityId: null },
      ],
    };
    const select = { id: true, recommendationId: true } as const;
    // Only rules in Spaces they can still read, since a match
    // is quoted back and may be retired. One who left Payments wrote rules
    // there that a curator may have rewritten since.
    const readable = await visibleSpaceIds(userId, workspaceId);
    const [rules, memories] = await Promise.all([
      this.prisma.convention.findMany({
        where: {
          workspaceId,
          status: ConventionStatus.ACTIVE,
          ...(args.id ? { id: args.id } : { body: contains }),
          AND: [
            authored,
            { OR: visibleScopeArms(readable, { multiTarget: true }) },
          ],
        },
        select: { ...select, body: true },
        take: OWN_RULE_MATCH_LIMIT,
      }),
      this.prisma.fact.findMany({
        where: {
          workspaceId,
          status: ConventionStatus.ACTIVE,
          ...(args.id ? { id: args.id } : { content: contains }),
          AND: [
            authored,
            { OR: visibleScopeArms(readable, { multiTarget: false }) },
          ],
        },
        select: { ...select, content: true },
        take: OWN_RULE_MATCH_LIMIT,
      }),
    ]);
    const live = [
      ...rules.map((r) => ({
        entityType: 'CONVENTION' as const,
        id: r.id,
        body: r.body,
        recommendationId: r.recommendationId,
      })),
      ...memories.map((m) => ({
        entityType: 'FACT' as const,
        id: m.id,
        body: m.content,
        recommendationId: m.recommendationId,
      })),
    ];

    // The capture behind a live rule, when the text matched the rule's (edited)
    // body and not the capture's, or the id was the rule's own.
    const covered = new Set(captures.map((c) => c.recommendationId));
    const uncovered = live
      .map((l) => l.recommendationId)
      .filter((r): r is string => r !== null && !covered.has(r));
    const behind =
      uncovered.length > 0
        ? await this.prisma.stagedMemoryChunk.findMany({
            where: {
              workspaceId,
              userId,
              discardedAt: null,
              recommendationId: { in: uncovered },
            },
            orderBy: { createdAt: 'desc' },
          })
        : [];

    // One match per rule: the newest capture of a proposal stands for it.
    const matches: OwnRuleMatch[] = [];
    const seen = new Set<string>();
    for (const chunk of [...captures, ...behind]) {
      const key = chunk.recommendationId ?? chunk.id;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({ kind: 'capture', chunk });
    }
    for (const rule of live) {
      if (rule.recommendationId && seen.has(rule.recommendationId)) continue;
      matches.push({
        kind: 'written',
        entityType: rule.entityType,
        id: rule.id,
        body: rule.body,
      });
    }
    return matches.slice(0, OWN_RULE_MATCH_LIMIT);
  }

  /**
   * True when `userId` is the only person behind a PENDING proposal, so
   * withdrawing their capture may dismiss it without `knowledge.publish`.
   *
   * Nobody else stands behind it when nothing reinforced it (`uniqueUserCount`
   * is 1), no other person's capture points at it (emergence), and its
   * originator, when set, is the caller.
   */
  async isSoleAuthorOfPendingProposal(args: {
    workspaceId: string;
    recommendationId: string;
    userId: string;
  }): Promise<boolean> {
    return this.isSoleAuthorOfProposal(args, RecommendationStatus.PENDING);
  }

  /**
   * The same test for a proposal in `status`: PENDING for a withdrawal, APPROVED
   * for an author's Undo of their own auto-added rule (`authorUndo`).
   */
  private async isSoleAuthorOfProposal(
    args: { workspaceId: string; recommendationId: string; userId: string },
    status: RecommendationStatus
  ): Promise<boolean> {
    const rec = await this.prisma.recommendation.findFirst({
      where: { id: args.recommendationId, workspaceId: args.workspaceId },
      select: { status: true, uniqueUserCount: true, originatorId: true },
    });
    if (!rec || rec.status !== status) return false;
    if (rec.uniqueUserCount !== 1) return false;
    if (rec.originatorId && rec.originatorId !== args.userId) return false;
    const othersCaptures = await this.prisma.stagedMemoryChunk.count({
      where: {
        recommendationId: args.recommendationId,
        OR: [{ userId: { not: args.userId } }, { userId: null }],
      },
    });
    return othersCaptures === 0;
  }

  /**
   * Whether `userId` may take back this live rule as its author: the same test
   * as a revoke's `authorUndo`, for `replaces`. Naming a rule retires it only
   * when its recorder could have retired it.
   *
   * This road starts from the rule, so it must first show the caller wrote it:
   * `isSoleAuthorOfProposal` only asks whether a second person stands behind a
   * proposal, and a connector's proposal has no originator, so every person
   * would pass for a rule that came from Slack or Notion.
   */
  async mayTakeBackAsAuthor(args: {
    workspaceId: string;
    conventionId: string;
    userId: string;
  }): Promise<boolean> {
    const rule = await this.prisma.convention.findFirst({
      where: { id: args.conventionId, workspaceId: args.workspaceId },
      select: TAKE_BACK_SELECT,
    });
    if (!rule?.recommendationId) return false;
    const wroteIt = await this.isShownAsAuthor({
      workspaceId: args.workspaceId,
      recommendationId: rule.recommendationId,
      userId: args.userId,
    });
    if (!wroteIt) return false;
    return this.authorMayTakeBack({
      workspaceId: args.workspaceId,
      userId: args.userId,
      recommendationId: rule.recommendationId,
      rule,
    });
  }

  /**
   * Whether a row names `userId` as this proposal's author: its originator, or
   * the person on a chunk behind it. An agent's capture sets the originator and
   * points its chunk here. A connector's sets neither, and its author is on the
   * chunk `sourceId` names, empty when the source could not name them.
   */
  private async isShownAsAuthor(args: {
    workspaceId: string;
    recommendationId: string;
    userId: string;
  }): Promise<boolean> {
    const rec = await this.prisma.recommendation.findFirst({
      where: { id: args.recommendationId, workspaceId: args.workspaceId },
      select: { originatorId: true, sourceId: true },
    });
    if (!rec) return false;
    if (rec.originatorId === args.userId) return true;
    const ownChunks = await this.prisma.stagedMemoryChunk.count({
      where: {
        userId: args.userId,
        OR: [
          { recommendationId: args.recommendationId },
          ...(rec.sourceId ? [{ id: rec.sourceId }] : []),
        ],
      },
    });
    return ownChunks > 0;
  }

  /**
   * An auto-added rule nobody reviewed, theirs alone, that nobody else
   * changed.
   *
   * "Nobody reviewed it" is `lastReviewedAt`, which a
   * person's review, "still true" or Restore stamps. `autoApproved` stays true
   * through `markReviewed`, and `autoProvisional` also clears when the rule
   * graduates on use, which nobody decided. A curator who rewrote, moved or
   * took over the rule decided something too, and none of those stamps it.
   */
  private async authorMayTakeBack(args: {
    workspaceId: string;
    userId: string;
    recommendationId: string;
    rule: TakeBackRule;
  }): Promise<boolean> {
    const { rule } = args;
    if (!rule.autoApproved || rule.lastReviewedAt !== null) return false;
    const soleAuthor = await this.isSoleAuthorOfProposal(
      {
        workspaceId: args.workspaceId,
        recommendationId: args.recommendationId,
        userId: args.userId,
      },
      RecommendationStatus.APPROVED
    );
    if (!soleAuthor) return false;
    if (
      await this.changedByAnother({
        workspaceId: args.workspaceId,
        conventionId: rule.id,
        userId: args.userId,
      })
    ) {
      return false;
    }
    return true;
  }

  /**
   * Whether someone other than `userId` edited, moved or took over the rule
   * (its `EDIT`, `RESCOPE` or `OWNER_CHANGE` audit rows). Then it is not the
   * author's alone to take back.
   */
  private async changedByAnother(args: {
    workspaceId: string;
    conventionId: string;
    userId: string;
  }): Promise<boolean> {
    const changes = await this.prisma.contextEvent.count({
      where: {
        workspaceId: args.workspaceId,
        entityType: ContextEntityType.CONVENTION,
        entityId: args.conventionId,
        action: {
          in: [
            ContextAction.EDIT,
            ContextAction.RESCOPE,
            ContextAction.OWNER_CHANGE,
          ],
        },
        actorId: { not: args.userId },
      },
    });
    return changes > 0;
  }

  /**
   * Revoke a learning the user changed their mind about. The row is found among
   * the caller's own rows in the session (`findRevocationTarget`), so another
   * person's id or session answers `not_found` instead of mutating their row.
   *
   * `contentMatch` is a fallback for when Claude lost the short id from its
   * context window - fuzzy match within the session, ambiguous-candidates if
   * ≥2 hits. If the row has already been APPROVED (live atom exists), we
   * refuse with `already_promoted` and leave the live atom untouched.
   */
  async revokeLearning(args: {
    workspaceId: string;
    sessionId: string;
    /** The caller. Only their own rows in the session can be revoked. */
    userId: string;
    id?: string;
    contentMatch?: string;
    /**
     * The caller has passed `knowledge.publish` for this row's scope (the
     * controller's id path asserts it). With it, an auto-inserted APPROVED rec
     * is reversed; without it, refused. A human-approved rec is refused either
     * way: retiring a reviewer's choice is the library's job, not a session's.
     */
    publishVerified?: boolean;
    /**
     * The Slack case: the person is pressing Undo on the private note that told
     * them their own capture went live. Without `knowledge.publish`, that
     * reverses an auto-inserted rule only while they are its sole author. Also
     * set by the session tool once `knowledge.publish` was refused. A
     * reviewer's approval still stands either way.
     */
    authorUndo?: boolean;
  }): Promise<RevokeLearningResult> {
    if (!args.id && !args.contentMatch) {
      throw new AppError('id or contentMatch required', 400);
    }

    const found = await this.findRevocationTarget(args);
    if ('refusal' in found) return found.refusal;
    const target = found.target;

    // Already revoked: idempotent OK.
    if (target.discardedAt) {
      return { ok: true, id: target.id, alreadyRevoked: true };
    }

    // Recommendation status decides whether we cascade-dismiss it or refuse.
    const recommendationId = target.recommendationId;
    let reversed = false;
    if (recommendationId) {
      const rec = await this.prisma.recommendation.findUnique({
        where: { id: recommendationId },
        select: { id: true, status: true },
      });
      if (rec?.status === RecommendationStatus.APPROVED) {
        // An APPROVED rec is a promoted, workspace-served rule: an ordinary revoke
        // cannot tear it down. The controller asserts `knowledge.publish` at the
        // row's scope and says so with `publishVerified`; on that, an
        // auto-inserted rec is reversed through the archive path. A reviewer's
        // approval is refused: undoing it belongs at /review. The approval
        // method lives on the Convention (`autoApproved`), at any status.
        const minted = await this.prisma.convention.findFirst({
          where: { recommendationId: rec.id, workspaceId: args.workspaceId },
          select: TAKE_BACK_SELECT,
        });
        const autoApproved = minted?.autoApproved ?? false;
        const authorMayReverse =
          minted !== null &&
          args.authorUndo === true &&
          (await this.authorMayTakeBack({
            workspaceId: args.workspaceId,
            userId: args.userId,
            recommendationId: rec.id,
            rule: minted,
          }));
        if (!(autoApproved && (args.publishVerified || authorMayReverse))) {
          return {
            ok: false,
            error: 'already_promoted',
            recommendationId: rec.id,
            autoApproved,
          };
        }
        await this.reverseAutoInsertedConvention(
          rec.id,
          args.workspaceId,
          args.userId
        );
        reversed = true;
      } else if (rec?.status === RecommendationStatus.PENDING) {
        // A proposal more than one person stands behind is each of theirs. The MCP
        // road asks `knowledge.publish` before calling here; the in-app chat
        // asks nothing, so the rule lives here where both arrive. The one
        // exception: a proposal's sole author may withdraw it.
        if (
          !args.publishVerified &&
          !(await this.isSoleAuthorOfPendingProposal({
            workspaceId: args.workspaceId,
            recommendationId: rec.id,
            userId: args.userId,
          }))
        ) {
          return {
            ok: false,
            error: 'shared_proposal',
            recommendationId: rec.id,
          };
        }
        // PENDING -> DISMISSED only, in one conditional write, so a reviewer's
        // Approve landing after the status read is not overwritten. The open
        // conflict this proposal challenges closes with it, as
        // `RecommendationService.dismiss` does. No `$transaction`: this service
        // can be built on a transaction client, and closing is safe to repeat.
        const claimed = await this.prisma.recommendation.updateMany({
          where: { id: rec.id, status: RecommendationStatus.PENDING },
          data: {
            status: RecommendationStatus.DISMISSED,
            resolvedById: args.userId,
            resolvedAt: new Date(),
          },
        });
        let withdrawn = claimed.count === 1;
        if (!withdrawn) {
          // A different caller moved it first. Already dismissed is the outcome the
          // agent asked for; anything else (approved) is not ours to undo.
          const current = await this.prisma.recommendation.findUnique({
            where: { id: rec.id },
            select: { status: true },
          });
          withdrawn = current?.status === RecommendationStatus.DISMISSED;
        } else {
          await this.prisma.atomConflict.updateMany({
            where: {
              workspaceId: args.workspaceId,
              challengerRecommendationId: rec.id,
              resolution: ConflictResolution.ROUTED,
              resolvedAt: null,
            },
            data: {
              resolution: ConflictResolution.KEEP_INCUMBENT,
              decidedBy: ConflictDecider.OWNER,
              resolvedById: args.userId,
              resolvedAt: new Date(),
            },
          });
        }
        if (!withdrawn) {
          return {
            ok: false,
            error: 'already_promoted',
            recommendationId: rec.id,
            autoApproved: false,
          };
        }
      }
    }

    await this.prisma.stagedMemoryChunk.update({
      where: { id: target.id },
      data: {
        discardedAt: new Date(),
        discardMode: 'revoked',
      },
    });

    return {
      ok: true,
      id: target.id,
      ...(args.contentMatch ? { contentMatched: true } : {}),
      ...(reversed ? { reversed: true } : {}),
    };
  }

  /**
   * Tear down the live atom an auto-insert created so an author's Undo removes
   * it from recall. Archives the ACTIVE Convention through
   * `ConventionService.archive`, which fires the KG revoke hook, and writes the
   * ARCHIVE audit row `retireRule` writes with the revoker as actor. The audit
   * write is awaited, but `append` swallows its own failure so it never fails
   * the revoke.
   *
   * Best-effort: if no ACTIVE convention is found (already archived, decayed or
   * never written) this is a no-op, and the caller still soft-deletes the
   * staged row.
   */
  private async reverseAutoInsertedConvention(
    recommendationId: string,
    workspaceId: string,
    actorId: string
  ): Promise<void> {
    const convention = await this.prisma.convention.findFirst({
      where: {
        recommendationId,
        workspaceId,
        status: ConventionStatus.ACTIVE,
      },
    });
    if (!convention) return;
    const archived = await serviceRegistry
      .getConventionService()
      .archive(convention.id, workspaceId);
    await serviceRegistry.getContextEventService().append({
      workspaceId,
      actorId,
      entityType: ContextEntityType.CONVENTION,
      entityId: convention.id,
      action: ContextAction.ARCHIVE,
      before: auditFieldsConvention(convention),
      after: auditFieldsConvention(archived),
    });
  }

  /**
   * Whether the rule or memory a live-looking atom was projected from is still
   * ACTIVE, for the anchor guard in `recordLearning`. An atom's `reverted` flag
   * is set by the CONVENTION_REVOKE job some seconds after the rule is
   * archived, so without this the guard would reinforce a rule just archived
   * and ignore a `replaces`. The row is the truth; the atom catches up. An atom
   * with no source row (a memory chunk) answers for itself.
   */
  private async atomSourceIsActive(
    workspaceId: string,
    atomId: string
  ): Promise<boolean> {
    const atom = await this.prisma.kgAtom.findFirst({
      where: { workspaceId, id: atomId },
      select: { conventionId: true, factId: true },
    });
    const live = { workspaceId, status: ConventionStatus.ACTIVE };
    if (atom?.conventionId) {
      return (
        (await this.prisma.convention.findFirst({
          where: { id: atom.conventionId, ...live },
          select: { id: true },
        })) !== null
      );
    }
    if (atom?.factId) {
      return (
        (await this.prisma.fact.findFirst({
          where: { id: atom.factId, ...live },
          select: { id: true },
        })) !== null
      );
    }
    return true;
  }

  /** The caller's rows in that session, and no one else's. */
  async listForSession(args: {
    workspaceId: string;
    sessionId: string;
    userId: string;
  }): Promise<StagedChunkRecord[]> {
    return this.prisma.stagedMemoryChunk.findMany({
      where: {
        workspaceId: args.workspaceId,
        sourceSessionId: args.sessionId,
        userId: args.userId,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * Partial update for the sidebar's inline edit, kind-flip and scope-clear.
   * The kind-to-file mapping is recomputed whenever `kind` changes:
   *   CONVENTION: scope/fileName cleared (real scope lives in pendingScope)
   *   PATTERN: codebase / patterns.md; GOTCHA: codebase / learnings.md
   *   PREFERENCE: personal / preferences.md
   *
   * Away from CONVENTION clears `pendingScope`; into CONVENTION leaves it NULL so
   * the UI re-prompts. `scope: null` clears `pendingScope` (CONVENTION rows only;
   * ignored on others). Authorship is preserved: `row.userId` is never
   * overwritten, even when another user edits a shared CONVENTION row.
   */
  async updateStagedFields(args: {
    workspaceId: string;
    sessionId: string;
    /** Caller's user id - used as fan-out fallback when row.userId is null. */
    userId?: string;
    id: string;
    content?: string;
    kind?: LearningKind;
    /** `null` clears `pendingScope`. Only meaningful on CONVENTION rows. */
    scope?: ConventionScope | null;
  }): Promise<StagedChunkRecord> {
    if (
      args.content === undefined &&
      args.kind === undefined &&
      args.scope === undefined
    ) {
      throw new AppError(
        'at least one of content, kind, scope is required',
        400
      );
    }

    const existing = await this.prisma.stagedMemoryChunk.findFirst({
      where: {
        id: args.id,
        workspaceId: args.workspaceId,
        sourceSessionId: args.sessionId,
      },
    });
    if (!existing) throw new AppError('Staged chunk not found', 404);
    if (existing.suggestedAt) {
      throw new AppError('Staged chunk already promoted', 409);
    }
    if (existing.discardedAt) {
      throw new AppError('Staged chunk already discarded', 409);
    }

    const data: Record<string, unknown> = {};

    if (args.content !== undefined) {
      if (
        typeof args.content !== 'string' ||
        args.content.trim().length === 0
      ) {
        throw new AppError('content must be a non-empty string', 400);
      }
      if (args.content.length > MAX_CONTENT_CHARS) {
        throw new AppError(
          `content exceeds ${MAX_CONTENT_CHARS} characters`,
          400
        );
      }
      data.content = args.content;
    }

    if (args.kind !== undefined) {
      if (!Object.values(LearningKind).includes(args.kind)) {
        throw new AppError(`invalid kind: ${String(args.kind)}`, 400);
      }
      if (args.kind !== existing.kind) {
        const target = stagingTargetForKind(args.kind);
        // scope/fileName are sentinel metadata for the staged chunk; the
        // real fan-out scope lives in pendingScope (user-picked) for every
        // kind. Clearing pendingScope on a kind flip forces the UI to
        // re-prompt for scope under the new kind.
        data.scope = target.scope;
        data.fileName = target.fileName;
        data.pendingScope = null;
      }
    }

    if (args.scope !== undefined) {
      // `scope: null` is the explicit "unpick" path. All kinds now use the
      // user-picked scope to fan out to Recommendation rows (the prior
      // PATTERN/GOTCHA/PREFERENCE auto-resolution was a UX lie - see the
      // KG_WRITEBACK_V2 PATTERN/GOTCHA/PREFERENCE fan-out change).
      data.pendingScope = (args.scope ?? null) as never;
    }

    if (Object.keys(data).length === 0) {
      // Nothing actually changes - return the existing row idempotently
      // instead of an empty update (saves a write).
      return existing;
    }

    const updated = await this.prisma.stagedMemoryChunk.update({
      where: { id: existing.id },
      data,
    });
    return updated;
  }

  /**
   * Free-chat explicit Suggest. Caller must provide `scopeByRow[id]` for every
   * selected CONVENTION row - server returns 400 otherwise. Scope-guarded
   * UPDATE; cross-session ids fall out as "not selected".
   */
  async suggestSelected(args: {
    workspaceId: string;
    sessionId: string;
    /**
     * The caller. Only their own rows are posted; ids that are not theirs,
     * even with the right session id, match nothing.
     */
    userId: string;
    ids: string[];
    scopeByRow?: Record<string, ConventionScope>;
    /** Why the proposals wait, when the caller held them. */
    holdReason?: HoldReason;
  }): Promise<SuggestResult> {
    if (args.ids.length === 0) {
      return { suggested: [], recommendationIds: [] };
    }
    const candidates = await this.prisma.stagedMemoryChunk.findMany({
      where: {
        id: { in: args.ids },
        workspaceId: args.workspaceId,
        sourceSessionId: args.sessionId,
        userId: args.userId,
        suggestedAt: null,
        discardedAt: null,
        kind: { not: null },
      },
    });

    // All kinds (CONVENTION/PATTERN/GOTCHA/PREFERENCE) now fan out to
    // Recommendation with a user-picked scope - the prior PATTERN/GOTCHA/
    // PREFERENCE auto-resolution to codebase/personal was a UX lie because
    // nothing on the receiving end consumed it.
    const missingScope = candidates.filter((c) => {
      const fromArg = args.scopeByRow?.[c.id];
      const fromCache = withSpaceScopeNames(
        c.pendingScope
      ) as ConventionScope | null;
      return !fromArg && !fromCache;
    });
    if (missingScope.length > 0) {
      throw new AppError(
        `Rows missing scope: ${missingScope.map((c) => c.shortId ?? c.id).join(', ')}`,
        400
      );
    }

    return this.fanOutSuggestions({
      workspaceId: args.workspaceId,
      candidates,
      suggestMode: 'user_confirm',
      defaultScope: null,
      scopeByRow: args.scopeByRow,
      holdReason: args.holdReason,
    });
  }

  private async fanOutSuggestions(args: {
    workspaceId: string;
    candidates: StagedChunkRecord[];
    suggestMode: 'task_done' | 'user_confirm';
    defaultScope: ConventionScope | null;
    scopeByRow: Record<string, ConventionScope> | undefined;
    holdReason?: HoldReason;
  }): Promise<SuggestResult> {
    const recommendationService = serviceRegistry.getRecommendationService();
    const suggested: StagedChunkRecord[] = [];
    const recommendationIds: string[] = [];

    for (const row of args.candidates) {
      // Race guard: stamp `suggestedAt` first via a conditional UPDATE; if
      // another worker beat us to it the row's suggestedAt is already set
      // and we skip the fan-out for it.
      const stamped = await this.prisma.stagedMemoryChunk.updateMany({
        where: { id: row.id, suggestedAt: null, discardedAt: null },
        data: { suggestedAt: new Date(), suggestMode: args.suggestMode },
      });
      if (stamped.count === 0) continue;

      try {
        const resolvedScope =
          args.scopeByRow?.[row.id] ??
          (withSpaceScopeNames(row.pendingScope) as ConventionScope | null) ??
          args.defaultScope;

        // One Recommendation per scope target, each carrying the target's
        // scopeLevel and spaceId so the /context Approve dialog honors the
        // user's chip pick. PATTERN/GOTCHA/PREFERENCE approve to a Convention
        // row too; the kind tag stays on the Recommendation.

        // Resolve the recorder's display name so /context shows who submitted
        // the learning. `originatorId` is the durable identity, but it is
        // FK-dropped to null when the token's `sub` has no local User row; this
        // label is the fallback.
        const recorder = row.userId
          ? await this.prisma.user.findUnique({
              where: { id: row.userId },
              select: { name: true, email: true },
            })
          : null;
        const capturedByLabel = (
          recorder?.name?.trim() ||
          recorder?.email ||
          'kg_writeback_v2'
        ).slice(0, 80);

        const targets = expandScopeToTargets(resolvedScope);
        let firstRecId: string | undefined;
        for (const target of targets) {
          const rec = await recommendationService.createProposal({
            type: recommendationTypeForKind(row.kind),
            body: row.content.slice(0, MAX_CONTENT_CHARS),
            workspaceId: args.workspaceId,
            // Per ROW, not per batch. A `suggest` call can carry candidates
            // from more than one session, and provenance is a property of the
            // capture rather than of the sweep that posted it. See
            // `capture-origin.ts` for why the class exists at all.
            sourceType: sourceTypeForSession(row.sourceSessionId),
            sourceId: row.id,
            // The Slack message a person saved, so /review can open it.
            sourceUrl: sourceUrlForCapture(row.sourceSessionId, row.evidence),
            capturedBy: capturedByLabel,
            // Carry the originating user so a PREFERENCE row is inbox-visible
            // only to its recorder. Harmless on a CONVENTION rec:
            // `preferenceVisibilityWhere` narrows by originatorId only for
            // type=PREFERENCE, so shared kinds stay workspace-visible.
            originatorId: row.userId ?? undefined,
            // The classification the recorder stated, carried across the
            // staged→queued boundary. `?? undefined` rather than a fallback: an
            // unclassified capture must stay unclassified on the Recommendation,
            // so a placeholder is never read downstream as a decision.
            domain: row.domain ?? undefined,
            // The origin crosses the staged→queued boundary with it.
            originRepoUrl: row.originRepoUrl ?? undefined,
            // And so does the end date. The approve paths copy a
            // Recommendation's `expiresAt` onto the rule, where the daily
            // expiry sweep (`connector-atom-expiry.job.ts`) archives it.
            expiresAt: row.validUntil,
            scopeLevel: target.scopeLevel,
            spaceId: target.spaceId,
            holdReason: args.holdReason,
          });
          if (rec && !firstRecId) firstRecId = rec.id;
          if (rec) recommendationIds.push(rec.id);
        }
        if (!firstRecId) {
          // Every target returned null, which `createProposal` does for two
          // opposite reasons. A collapse into a PENDING duplicate has a survivor
          // to point at (as the emergence path recovers it); a suppression (a
          // reviewer dismissed this body) has nothing, so the row is discarded
          // and says why. Either way it must not stay stamped with no rec.
          const survivor =
            await recommendationService.findActivePendingProposalByBody({
              workspaceId: args.workspaceId,
              type: recommendationTypeForKind(row.kind),
              body: row.content.slice(0, MAX_CONTENT_CHARS),
            });
          if (survivor) {
            firstRecId = survivor.id;
          } else {
            await this.prisma.stagedMemoryChunk.update({
              where: { id: row.id },
              data: { discardedAt: new Date(), discardMode: 'suppressed' },
            });
            logger.info(
              '[staging] fan-out suppressed: a reviewer dismissed this body before',
              { workspaceId: args.workspaceId, chunkId: row.id }
            );
            continue;
          }
        }
        await this.prisma.stagedMemoryChunk.update({
          where: { id: row.id },
          data: { recommendationId: firstRecId },
        });

        const refreshed = await this.prisma.stagedMemoryChunk.findUnique({
          where: { id: row.id },
        });
        if (refreshed) suggested.push(refreshed);
      } catch (err) {
        // The fan-out threw after the optimistic `suggestedAt` stamp. Left as is,
        // the row could never be re-suggested (every fan-out filters
        // `suggestedAt: null`) and would surface as a misleading "already
        // promoted" 409. Roll the stamp back so the row stays re-fannable and the
        // real error propagates, scoped to our own stamp (`suggestMode` matches).
        await this.prisma.stagedMemoryChunk.updateMany({
          where: { id: row.id, suggestMode: args.suggestMode },
          data: {
            suggestedAt: null,
            suggestMode: null,
            recommendationId: null,
          },
        });
        throw err;
      }
    }

    return { suggested, recommendationIds };
  }
}

// ── Helpers (module-private) ────────────────────────────────────────────────

/**
 * The learning with every secret in it redacted. Atoms were redacted
 * when written, but the staged row before them was not, so a key an agent
 * recorded was stored as typed and carried into shared memory on approval. This
 * runs after `attestStatedBy` has checked `statedBy` against the hook's hashes,
 * so redacting it cannot cost a vouched rule its proof.
 */
function withoutSecrets(input: RecordLearningInput): RecordLearningInput {
  const redact = (s: string): string => redactSecretsInString(s).text;
  const { evidence } = input;
  return {
    ...input,
    content: redact(input.content),
    ...(evidence && {
      evidence: {
        ...evidence,
        ...(evidence.snippets && { snippets: evidence.snippets.map(redact) }),
        ...(evidence.statedBy !== undefined && {
          statedBy: redact(evidence.statedBy),
        }),
      },
    }),
  };
}

function validateRecordLearningInput(input: RecordLearningInput): void {
  if (!input.workspaceId) throw new AppError('workspaceId required', 400);
  if (!input.sessionId) throw new AppError('sessionId required', 400);
  if (typeof input.content !== 'string' || input.content.trim().length === 0) {
    throw new AppError('content must be a non-empty string', 400);
  }
  if (input.content.length > MAX_CONTENT_CHARS) {
    throw new AppError(`content exceeds ${MAX_CONTENT_CHARS} characters`, 400);
  }
  if (!Object.values(LearningKind).includes(input.kind)) {
    throw new AppError(`invalid kind: ${String(input.kind)}`, 400);
  }
}

// Lowercase, collapse-whitespace normalization, so "use text-sm as default"
// and "Use  text-sm  as default" don't both land.
function normalizeForDedupe(content: string): string {
  return content.toLowerCase().replace(/\s+/g, ' ').trim();
}

function enforceRecordRateLimit(workspaceId: string, sessionId: string): void {
  const key = `${workspaceId}:${sessionId}`;
  const now = Date.now();
  const window = recordRateBuckets.get(key) ?? [];
  const fresh = window.filter((t) => now - t < RECORD_RATE_WINDOW_MS);
  if (fresh.length >= RECORD_RATE_LIMIT) {
    throw new AppError(
      `rate limit: max ${RECORD_RATE_LIMIT} learnings per minute per session`,
      429
    );
  }
  fresh.push(now);
  recordRateBuckets.set(key, fresh);
}

// Map a chat-learning kind to the RecommendationType it fans out as. All
// four currently land as Convention rows on approval (approveConvention
// path) - the kind label sticks around on the Recommendation so /context
// can show "Pattern" / "Gotcha" / "Convention" distinctly
// in the pending-review queue.
function recommendationTypeForKind(
  kind: LearningKind | null | undefined
): RecommendationType {
  switch (kind) {
    case LearningKind.PATTERN:
      return RecommendationType.PATTERN;
    case LearningKind.GOTCHA:
      return RecommendationType.GOTCHA;
    case LearningKind.FACT:
      return RecommendationType.FACT;
    case LearningKind.CONVENTION:
    default:
      return RecommendationType.CONVENTION;
  }
}

function stagingTargetForKind(kind: LearningKind): {
  scope: string;
  fileName: string;
} {
  // PATTERN/GOTCHA → codebase/<file>.md.
  // CONVENTION / FACT rows leave these as harmless sentinels - they don't
  // write to any memory file directly; their content becomes a Convention /
  // Fact row at approve-time.
  switch (kind) {
    case LearningKind.PATTERN:
      return { scope: 'codebase', fileName: 'patterns.md' };
    case LearningKind.GOTCHA:
      return { scope: 'codebase', fileName: 'learnings.md' };
    case LearningKind.FACT:
      return { scope: STORED_SHARED_SCOPE, fileName: STORED_FACTS_FILE_NAME };
    case LearningKind.CONVENTION:
      return { scope: STORED_SHARED_SCOPE, fileName: 'conventions.md' };
  }
}

function generateShortId(): string {
  // 4 lowercase hex chars off a per-call random - collision domain is 1/65k
  // within a (workspace, session) scope; the unique constraint + retry loop
  // handles the rare hit.
  const buf = createHash('sha256')
    .update(`${Date.now()}:${Math.random()}`)
    .digest('hex');
  return `lrn_${buf.slice(0, 4)}`;
}

function isShortIdCollision(err: unknown): boolean {
  // Prisma surfaces unique-constraint violations as P2002. We don't import
  // PrismaClientKnownRequestError to avoid the runtime dep ordering issue -
  // duck-type the code instead.
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code: string }).code === 'P2002'
  );
}

interface ScopeTarget {
  readonly scopeLevel: ContextScopeLevel;
  readonly spaceId?: string;
}

function expandScopeToTargets(scope: ConventionScope | null): ScopeTarget[] {
  if (!scope) return [{ scopeLevel: ContextScopeLevel.WORKSPACE }];
  switch (scope.level) {
    case 'workspace':
      return [{ scopeLevel: ContextScopeLevel.WORKSPACE }];
    case 'space':
      return [
        {
          scopeLevel: ContextScopeLevel.PROJECT,
          spaceId: scope.spaceId,
        },
      ];
  }
}

function extractVersionFromContent(content: string): number {
  const match = content.match(/^---\s*\n[\s\S]*?version:\s*(\d+)[\s\S]*?\n---/);
  return match ? parseInt(match[1], 10) : 0;
}

function addFrontmatter(
  content: string,
  authorId: string,
  version: number
): string {
  const stripped = content.replace(FRONTMATTER_REGEX, '');
  const frontmatter = [
    '---',
    `lastUpdated: ${new Date().toISOString()}`,
    `updatedBy: user:${authorId}`,
    `version: ${version}`,
    '---',
  ].join('\n');
  return `${frontmatter}\n${stripped}`;
}
