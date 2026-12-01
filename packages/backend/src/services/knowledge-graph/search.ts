// Search: who is asking, open disputes, and the space, workspace and similarity searches.

import {
  ConflictDetector,
  ConflictEntityType,
  ConflictLabel,
  ConflictResolution,
  ConventionStatus,
  RecommendationStatus,
} from '@prisma/client';
import MiniSearch from 'minisearch';

import {
  anonymousPrincipal,
  billedPersonOf,
  type RecallAudience,
  type RecallPrincipal,
} from '@/lib/kg/atom-acl';
import { CONVENTION_ATOM_PREFIX, FACT_ATOM_PREFIX } from '@/lib/kg/atom-keys';
import { KG_EMBEDDING_MODEL } from '@/lib/kg/embedding-model';
import { anchorMatches } from '@/lib/kg/path-anchors';
import {
  PROSE_ATOM_TYPES,
  isLegacySkillAtom,
  type ManifestEntry,
  type DisputedRule,
  type WorkspaceManifestEntry,
  isRunOutcomeAtom,
  classifyTaskContext,
} from '@/lib/types/knowledge-graph';
import { counter, histogram } from '@/lib/utils/metrics.util';
import { editionPeople } from '@/services/edition-people';

import {
  DEFAULT_BM25_CONFIG,
  isSemanticRetrievalEnabled,
  getCosineReadFloor,
} from './config';
import type { BM25RetrievalConfig } from './config';
import {
  cutOnWord,
  DISPUTED_RULE_MAX_CHARS,
  OPEN_DISPUTES_READ_CAP,
  factAsOf,
  isAgentUnreviewed,
} from './render';
import {
  injectedAtomMeta,
  EMPTY_SEARCH_OUTCOME,
  searchMatchedBy,
} from './results';
import type { KnowledgeSearchResult, KnowledgeSearchOutcome } from './results';
import { INDEX_TTL_MS } from './storage';
import type { PrismaLike, IndexDoc } from './storage';
import {
  buildMiniSearchOptions,
  searchableBody,
  buildSearchCoverageIdf,
  passesRelevanceGate,
  governedScore,
  searchableTagsText,
  defaultTokenize,
} from './text';
import type { RelevanceMode } from './text';
import type { KnowledgeGraphService } from '../knowledge-graph.service';

/**
 * Resolve who is asking, once.
 *
 * Deliberately uncached. A TTL cache here would make the KG a wider read
 * path than REST for the length of the TTL: `canViewDoc` re-queries access
 * on every call, so a user removed from a space loses REST access instantly
 * but would keep KG access until the entry expired. Invariant #1 is absolute,
 * and two indexed lookups per recall is a cheap price for it.
 *
 * "Memoized per request" means the CALLER resolves once and passes the
 * principal down - not that this method holds state between requests.
 */
export async function resolveRecallPrincipal(
  this: KnowledgeGraphService,
  userId: string,
  audience: RecallAudience
): Promise<RecallPrincipal> {
  const [workspaceIds, spaceIds] = await Promise.all([
    editionPeople().workspaceIdsOf(userId),
    editionPeople().readableSpaceIds(userId),
  ]);
  return {
    kind: 'user',
    audience,
    userId,
    workspaceIds,
    spaceIds,
  };
}

/**
 * The one place a transport turns its identity into a principal.
 *
 * Every MCP / HTTP entry point resolves through here rather than constructing
 * a principal inline, so the fallback order is stated once: a real user wins,
 * then nothing. The last branch is invariant #5 - degrade to silence, never
 * to unfiltered.
 */
export async function resolveTransportPrincipal(
  this: KnowledgeGraphService,
  args: {
    userId?: string | null;
    /**
     * Required, same argument as `userId` above: a transport that forgets to
     * say who the bytes are for would otherwise default into serving a model
     * unfiltered. Every caller is an egress site and has to name itself.
     */
    audience: RecallAudience;
  }
): Promise<RecallPrincipal> {
  if (args.userId)
    return this.resolveRecallPrincipal(args.userId, args.audience);
  return anonymousPrincipal(args.audience);
}

/**
 * The read-side choke point. Every recall loader funnels through here, so a new
 * recall path cannot leak by forgetting to filter: it can only leak by taking the
 * mutation loader, which the branded `Redacted<>` return type makes a compile error.
 *
 * There is no per-atom ACL (`atomVisibleTo` does not exist; see
 * `lib/kg/atom-acl.ts`). Atoms are scope-filtered by the recall paths via
 * `filterWorkspaceAtomsByScope`, which needs a scope chain a loader does not have.
 * Atoms are not withheld from a model by their source either: no names or emails
 * reach an agent because `modelTransportMasker` masks them on the way out. So
 * `redactedCount` is 0 for every audience until per-person authorization exists.
 */
/**
 * The workspace's live rules under an open challenge, keyed by atom id. A rule a
 * person disputed in /review, or that Ask or the contradiction hold paired with a
 * newer claim, keeps serving until an owner decides, and its line says so.
 *
 * Read per recall, never cached with the atoms: a dispute filed a minute ago must
 * reach the next prompt, and the recall snapshot is held for 30 minutes. A
 * challenger is quoted only when the reader can see its space, so a correction
 * filed in a private space cannot reach another space's person through a shared
 * rule. The spaces this recall serves count as seen, since recall only serves a
 * space to a reader who can read it (`resolveContextScope`'s workspace-only gate).
 */
export async function readOpenDisputes(
  this: KnowledgeGraphService,
  workspaceId: string,
  principal: RecallPrincipal,
  /** The spaces whose rules this recall serves. */
  servedSpaceIds: readonly string[]
): Promise<Map<string, DisputedRule>> {
  const conflicts = await this.prisma.atomConflict.findMany({
    where: {
      workspaceId,
      label: ConflictLabel.CONTRADICTS,
      resolution: {
        in: [ConflictResolution.ROUTED, ConflictResolution.PENDING],
      },
      entityType: {
        in: [ConflictEntityType.CONVENTION, ConflictEntityType.FACT],
      },
    },
    orderBy: { detectedAt: 'asc' },
    take: OPEN_DISPUTES_READ_CAP,
    select: {
      incumbentId: true,
      entityType: true,
      detector: true,
      detectedAt: true,
      challengerId: true,
      challengerRecommendationId: true,
    },
  });
  const disputes = new Map<string, DisputedRule>();
  if (conflicts.length === 0) return disputes;

  const recIds = conflicts.flatMap((c) =>
    c.challengerRecommendationId ? [c.challengerRecommendationId] : []
  );
  const conventionIds = conflicts.flatMap((c) =>
    !c.challengerRecommendationId && c.challengerId ? [c.challengerId] : []
  );
  // A challenger that was dismissed, or a rule that has gone, leaves its conflict
  // open but disputes nothing.
  const [recs, conventions] = await Promise.all([
    recIds.length > 0
      ? this.prisma.recommendation.findMany({
          where: {
            workspaceId,
            id: { in: recIds },
            status: RecommendationStatus.PENDING,
          },
          select: { id: true, body: true, spaceId: true },
        })
      : [],
    conventionIds.length > 0
      ? this.prisma.convention.findMany({
          where: {
            workspaceId,
            id: { in: conventionIds },
            status: ConventionStatus.ACTIVE,
          },
          select: { id: true, body: true, spaceId: true },
        })
      : [],
  ]);
  const challengers = new Map(
    [...recs, ...conventions].map((row) => [row.id, row])
  );
  const visible = (spaceId: string | null): boolean =>
    spaceId === null ||
    principal.kind === 'system' ||
    principal.spaceIds.includes(spaceId) ||
    servedSpaceIds.includes(spaceId);

  for (const conflict of conflicts) {
    const challenger = challengers.get(
      conflict.challengerRecommendationId ?? conflict.challengerId ?? ''
    );
    if (!challenger) continue;
    const atomId =
      conflict.entityType === ConflictEntityType.FACT
        ? `${FACT_ATOM_PREFIX}${conflict.incumbentId}`
        : `${CONVENTION_ATOM_PREFIX}${conflict.incumbentId}`;
    const byAgent = conflict.detector === ConflictDetector.AGENT;
    // An agent's line is never carried: it would be quoted into every other
    // session's block unreviewed (see `renderDisputedSuffix`). The rule is
    // still marked; a later person's challenge supplies the quote.
    const body =
      !byAgent && visible(challenger.spaceId)
        ? cutOnWord(challenger.body, DISPUTED_RULE_MAX_CHARS)
        : undefined;
    const held = disputes.get(atomId);
    // Oldest first, so `since` is when the rule was first disputed; the
    // quote is the first challenger this reader may see. One person's
    // challenge makes the whole line a dispute rather than an agent's flag.
    if (!held) {
      disputes.set(atomId, {
        since: conflict.detectedAt.toISOString(),
        ...(body ? { body } : {}),
        ...(byAgent ? { byAgent: true as const } : {}),
      });
      continue;
    }
    const { byAgent: heldByAgent, ...rest } = held;
    disputes.set(atomId, {
      ...rest,
      ...(!rest.body && body ? { body } : {}),
      ...(heldByAgent && byAgent ? { byAgent: true as const } : {}),
    });
  }
  return disputes;
}

export function redactForPrincipal<T extends ManifestEntry>(
  this: KnowledgeGraphService,
  atoms: readonly T[],
  principal: RecallPrincipal
): { atoms: T[]; redactedCount: number } {
  // Per-atom PERSON authorization is still absent.
  void principal;
  return { atoms: [...atoms], redactedCount: 0 };
}

/** On-demand search for the MCP tool. */
export async function searchSpace(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string;
    query: string;
    tags?: string[];
    limit?: number;
    retrieval?: Partial<BM25RetrievalConfig>;
    /** Injectable exploration RNG for the moat re-rank
     * (`rankingConfidence`'s Thompson draw). Defaults to `Math.random`; tests pin
     * it for determinism. Mirrors `buildContextForRun`. */
    rng?: () => number;
    /**
     * Without an identity, any space person could pull the body of a private
     * doc they cannot open through `GET /docs/:id`. Required, not optional.
     */
    principal: RecallPrincipal;
    /** Attach `atomMeta` to every result. See {@link KnowledgeSearchResult}. */
    withAtomMeta?: boolean;
  }
): Promise<KnowledgeSearchOutcome> {
  const { workspaceId, spaceId, query, tags, limit, principal } = args;
  const retrieval: BM25RetrievalConfig = {
    ...DEFAULT_BM25_CONFIG,
    ...(args.retrieval ?? {}),
  };
  const cap = Math.min(limit ?? 10, 20);
  // When semantic retrieval is on (default), Engine B
  // routes both arms through the shared moat ranking (`governedScore`) and unions
  // them; the `=false` kill switch keeps the raw-BM25 lexical path (the
  // eval-runner's lexical A/B baseline).
  const governed = isSemanticRetrievalEnabled();
  const taskClass = classifyTaskContext({ query });
  const rng = args.rng ?? Math.random;
  counter('kg.search.calls', { spaceId });

  // Search reads from PG (no object-store DR lag), see recall.
  const loaded = await this.loadManifestForRecall(
    workspaceId,
    spaceId,
    principal
  );
  if (!loaded) return EMPTY_SEARCH_OUTCOME;
  // An empty corpus still reports WHY it is empty. If the
  // ACL removed everything, `redactedCount > 0` is what lets the surface say
  // "nothing you have access to" instead of "there are none".
  if (loaded.manifest.atoms.length === 0) {
    return {
      ...EMPTY_SEARCH_OUTCOME,
      redactedCount: loaded.redactedCount,
    };
  }

  const index = await this.getOrBuildIndex(
    workspaceId,
    spaceId,
    loaded,
    principal
  );
  const hits = index.search(query, buildMiniSearchOptions(retrieval));

  const byId = new Map(loaded.manifest.atoms.map((a) => [a.id, a]));
  const normalizedTagFilter = (tags ?? []).map((t) => this.normalizeTag(t));
  const topScore = hits.length > 0 ? (hits[0].score as number) : 0;
  // Fitted over the corpus actually being searched, so the coverage floor is
  // density-aware rather than a raw fraction. See `buildSearchCoverageIdf`.
  const coverageIdf = buildSearchCoverageIdf(loaded.manifest.atoms, query);
  const passesTagFilter = (entry: ManifestEntry): boolean =>
    normalizedTagFilter.length === 0 ||
    normalizedTagFilter.every((t) => entry.tags.includes(t));
  const toResult = (
    entry: ManifestEntry,
    score: number
  ): KnowledgeSearchResult => {
    const asOf = factAsOf(entry);
    const base: KnowledgeSearchResult = {
      id: entry.id,
      type: entry.type ?? 'task',
      tags: entry.tags,
      body: entry.body,
      confidence: entry.confidence,
      lastAccessedAt: entry.lastAccessedAt,
      score,
      ...(isAgentUnreviewed(entry) ? { agentUnreviewed: true } : {}),
      ...(asOf ? { asOf } : {}),
      ...(args.withAtomMeta ? { atomMeta: injectedAtomMeta(entry) } : {}),
    };
    return base;
  };

  // ── Lexical arm ── In governed mode collect a wider BM25 pool (top ~50) so
  // the moat re-rank + union can reorder before the cap; the kill-switch caps
  // in-loop with the raw BM25 score.
  const lexCutoff = governed ? 50 : cap;
  const lexical: KnowledgeSearchResult[] = [];
  let belowThreshold = 0;
  for (const hit of hits) {
    if (lexical.length >= lexCutoff) break;
    const score = hit.score as number;
    const entry = byId.get(hit.id as string);
    if (!entry) continue;
    if (isLegacySkillAtom(entry)) continue;
    if (
      !passesRelevanceGate(
        score,
        topScore,
        query,
        searchableBody(entry.body),
        'ingestion',
        {
          docTags: entry.tags,
          idfByTerm: coverageIdf,
        }
      )
    ) {
      belowThreshold++;
      continue;
    }
    if (entry.reverted) continue;
    if (entry.confidence < 0.3) continue;
    if (!passesTagFilter(entry)) continue;
    const relevance = topScore > 0 ? score / topScore : 0;
    lexical.push(
      toResult(
        entry,
        governed ? governedScore(entry, relevance, taskClass, rng) : score
      )
    );
  }

  let out: KnowledgeSearchResult[];
  let semanticCount = 0;
  if (governed && query.trim()) {
    // Semantic arm: union embedded prose atoms with cosine >= floor that the lexical
    // gate missed, scored through the same `governedScore` so a stale, low-trust or
    // provisional atom cannot outrank a fresh, trusted one. Full pool (not residual
    // slots) so the arms compete fairly. Gated by the per-atom current-model vector
    // filter: an un-embedded corpus gives an empty pool and no embed call, and an embed
    // outage gives an empty map, so silence, never lexical.
    const seen = new Set(lexical.map((r) => r.id));
    // Every rule the arm could reach, the lexical hits included, sizes the bar.
    const comparable = loaded.manifest.atoms.filter(
      (a) =>
        !a.reverted &&
        a.confidence >= 0.3 &&
        (PROSE_ATOM_TYPES as readonly string[]).includes(a.type) &&
        Array.isArray(a.embedding) &&
        a.embedding.length > 0 &&
        a.embeddingModel === KG_EMBEDDING_MODEL &&
        passesTagFilter(a)
    );
    const prose = comparable.filter((a) => !seen.has(a.id));
    const { cosines } = await this.computeSemanticCosines(
      query,
      prose,
      getCosineReadFloor(comparable.length),
      workspaceId,
      { billedTo: billedPersonOf(principal) }
    );
    const semantic: KnowledgeSearchResult[] = [];
    for (const [id, cos] of cosines) {
      const entry = byId.get(id);
      if (!entry) continue;
      semantic.push(toResult(entry, governedScore(entry, cos, taskClass, rng)));
    }
    // Union → sort by the governed [0,1] score → cap. Both arms are now on one
    // scale, so the cross-call merge in `searchKnowledgeProxy` honors the moat.
    out = [...lexical, ...semantic]
      .sort((a, b) => b.score - a.score)
      .slice(0, cap);
    const semanticIds = new Set(semantic.map((r) => r.id));
    semanticCount = out.filter((r) => semanticIds.has(r.id)).length;
  } else {
    out = lexical;
  }

  histogram('kg.search.results_count', out.length, { spaceId });
  if (belowThreshold > 0) {
    histogram('kg.search.below_threshold', belowThreshold, { spaceId });
  }
  return {
    results: out,
    // What the asker could in principle have matched. The redacted set is not counted
    // here, or `corpusSize` would imply access.
    corpusSize: loaded.manifest.atoms.length,
    redactedCount: loaded.redactedCount,
    matchedBy: searchMatchedBy(out.length, semanticCount),
  };
}

export async function searchWorkspace(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    query: string;
    tags?: string[];
    limit?: number;
    scopeSpaceId?: string;
    /**
     * The *Everything* Ask's space set. Widens the
     * `scope:project:` arm to several spaces at once; see
     * `filterWorkspaceAtomsByScope` for why a `searchSpace` fan-out cannot do
     * this job. Absent → unchanged single-space behaviour.
     */
    scopeSpaceIds?: readonly string[];
    /** Injectable exploration RNG for the moat re-rank;
     * defaults to `Math.random`, pinned by tests. Mirrors `buildContextForRun`. */
    rng?: () => number;
    /**
     * The doc ACL. A `system` principal carries no user
     * identity at all, which is why this is a principal and not a user id.
     */
    principal: RecallPrincipal;
    /** Attach `atomMeta` to every result. See {@link KnowledgeSearchResult}. */
    withAtomMeta?: boolean;
  }
): Promise<KnowledgeSearchOutcome> {
  const { workspaceId, query, tags, limit, scopeSpaceId, principal } = args;
  const cap = Math.min(limit ?? 10, 20);
  // Engine B moat re-rank + semantic union (default on);
  // `=false` kill switch keeps the raw-BM25 lexical path.
  const governed = isSemanticRetrievalEnabled();
  const taskClass = classifyTaskContext({ query });
  const rng = args.rng ?? Math.random;

  // Search reads from PG (no object-store DR lag), see recall.
  const wsLoaded = await this.loadWorkspaceManifestForRecall(
    workspaceId,
    principal
  );
  if (!wsLoaded) return EMPTY_SEARCH_OUTCOME;
  if (wsLoaded.manifest.atoms.length === 0) {
    return { ...EMPTY_SEARCH_OUTCOME, redactedCount: wsLoaded.redactedCount };
  }

  const allAtoms = wsLoaded.manifest.atoms;
  const scopeAllowed = new Set(
    this.filterWorkspaceAtomsByScope(allAtoms, {
      workspaceId,
      spaceId: scopeSpaceId,
      spaceIds: args.scopeSpaceIds,
    }).map((a) => a.id)
  );
  if (scopeAllowed.size === 0) {
    // Scope tags (not the doc ACL) removed everything. `corpusSize` reports
    // what the asker could have matched, which here is zero.
    return { ...EMPTY_SEARCH_OUTCOME, redactedCount: wsLoaded.redactedCount };
  }

  const cacheKey = `ws:${workspaceId}|${this.principalCacheKey(principal)}`;
  const cached = this.indexCache.get(cacheKey);
  const fresh =
    cached &&
    cached.etag === wsLoaded.etag &&
    Date.now() - cached.builtAt.getTime() < INDEX_TTL_MS;

  let index: MiniSearch<IndexDoc>;
  if (fresh) {
    index = cached.index;
  } else {
    index = new MiniSearch<IndexDoc>({
      fields: ['body', 'tagsText'],
      storeFields: ['id'],
      tokenize: defaultTokenize,
      processTerm: (term) => this.normalizeTag(term),
    });
    const docs: IndexDoc[] = allAtoms
      .filter((a) => !a.reverted)
      .map((a) => ({
        id: a.id,
        body: searchableBody(a.body),
        tagsText: searchableTagsText(a.tags),
      }));
    index.addAll(docs);
    this.indexCache.set(cacheKey, {
      index,
      etag: wsLoaded.etag,
      builtAt: new Date(),
    });
  }

  const retrieval: BM25RetrievalConfig = { ...DEFAULT_BM25_CONFIG };
  const hits = index.search(query, buildMiniSearchOptions(retrieval));
  const byId = new Map(allAtoms.map((a) => [a.id, a]));
  const normalizedTagFilter = (tags ?? []).map((t) => this.normalizeTag(t));
  const topScore = hits.length > 0 ? (hits[0].score as number) : 0;
  // Fitted over the corpus actually being searched, so the coverage floor is
  // density-aware rather than a raw fraction. See `buildSearchCoverageIdf`.
  const coverageIdf = buildSearchCoverageIdf(allAtoms, query);
  const passesTagFilter = (entry: WorkspaceManifestEntry): boolean =>
    normalizedTagFilter.length === 0 ||
    normalizedTagFilter.every((t) => entry.tags.includes(t));
  const toResult = (
    entry: WorkspaceManifestEntry,
    score: number
  ): KnowledgeSearchResult => {
    const asOf = factAsOf(entry);
    return {
      id: entry.id,
      type: entry.type,
      tags: entry.tags,
      body: entry.body,
      confidence: entry.confidence,
      lastAccessedAt: entry.lastAccessedAt,
      score,
      ...(isAgentUnreviewed(entry) ? { agentUnreviewed: true } : {}),
      ...(asOf ? { asOf } : {}),
      ...(args.withAtomMeta ? { atomMeta: injectedAtomMeta(entry) } : {}),
    };
  };

  // ── Lexical arm ── govern: wider pool (top ~50) for the moat re-rank + union;
  // kill-switch caps in-loop with the raw BM25 score.
  const lexCutoff = governed ? 50 : cap;
  const lexical: KnowledgeSearchResult[] = [];
  for (const hit of hits) {
    if (lexical.length >= lexCutoff) break;
    const score = hit.score as number;
    const entry = byId.get(hit.id as string);
    if (!entry) continue;
    if (isLegacySkillAtom(entry)) continue;
    if (!scopeAllowed.has(entry.id)) continue;
    if (
      !passesRelevanceGate(
        score,
        topScore,
        query,
        searchableBody(entry.body),
        'ingestion',
        {
          docTags: entry.tags,
          idfByTerm: coverageIdf,
        }
      )
    )
      continue;
    if (entry.reverted) continue;
    if (entry.confidence < 0.3) continue;
    if (!passesTagFilter(entry)) continue;
    const relevance = topScore > 0 ? score / topScore : 0;
    lexical.push(
      toResult(
        entry,
        governed ? governedScore(entry, relevance, taskClass, rng) : score
      )
    );
  }

  const outcome = (
    results: KnowledgeSearchResult[],
    fromSemantic: number
  ): KnowledgeSearchOutcome => ({
    results,
    corpusSize: scopeAllowed.size,
    redactedCount: wsLoaded.redactedCount,
    matchedBy: searchMatchedBy(results.length, fromSemantic),
  });

  if (!(governed && query.trim())) return outcome(lexical, 0);

  // ── Semantic arm ── see `searchSpace`. Union scope-allowed
  // embedded prose atoms whose cosine ≥ floor that the lexical gate missed,
  // scored through the same moat (`governedScore`); full-pool so the arms compete
  // fairly; silence on an un-embedded corpus / embed outage.
  const seen = new Set(lexical.map((r) => r.id));
  // Every rule the arm could reach, the lexical hits included, sizes the bar.
  const comparable = allAtoms.filter(
    (a) =>
      !a.reverted &&
      a.confidence >= 0.3 &&
      scopeAllowed.has(a.id) &&
      (PROSE_ATOM_TYPES as readonly string[]).includes(a.type) &&
      Array.isArray(a.embedding) &&
      a.embedding.length > 0 &&
      a.embeddingModel === KG_EMBEDDING_MODEL &&
      passesTagFilter(a)
  );
  const prose = comparable.filter((a) => !seen.has(a.id));
  const { cosines } = await this.computeSemanticCosines(
    query,
    prose,
    getCosineReadFloor(comparable.length),
    workspaceId,
    { billedTo: billedPersonOf(principal) }
  );
  const semantic: KnowledgeSearchResult[] = [];
  for (const [id, cos] of cosines) {
    const entry = byId.get(id);
    if (!entry) continue;
    semantic.push(toResult(entry, governedScore(entry, cos, taskClass, rng)));
  }
  // Union → sort by the governed [0,1] score → cap.
  const unioned = [...lexical, ...semantic]
    .sort((a, b) => b.score - a.score)
    .slice(0, cap);
  const semanticIds = new Set(semantic.map((r) => r.id));
  return outcome(unioned, unioned.filter((r) => semanticIds.has(r.id)).length);
}

/**
 * The live workspace atoms whose path anchors name any of `paths`, each with the
 * paths it matched. The review search's second half: a rule bound to a file a PR
 * changes is in reach of that PR whatever the review's questions say. Same anchors
 * and matcher as the hook's file channel in `buildContextForRun`, over the same
 * Space-scoped workspace manifest a search reads. Unlike the hook it ranks nothing
 * out (no help-kind hold, no usage suppression): a review checks the rule, it does
 * not spend an agent's attention on it.
 */
export async function findPathAnchoredAtoms(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    paths: readonly string[];
    scopeSpaceIds: readonly string[];
    principal: RecallPrincipal;
  }
): Promise<Array<{ result: KnowledgeSearchResult; paths: string[] }>> {
  const { workspaceId, paths, principal } = args;
  if (paths.length === 0) return [];
  const wsLoaded = await this.loadWorkspaceManifestForRecall(
    workspaceId,
    principal
  );
  if (!wsLoaded) return [];
  const scoped = this.filterWorkspaceAtomsByScope(wsLoaded.manifest.atoms, {
    workspaceId,
    spaceIds: args.scopeSpaceIds,
  }).filter((atom) => !isLegacySkillAtom(atom) && atom.confidence >= 0.3);
  const found: Array<{ result: KnowledgeSearchResult; paths: string[] }> = [];
  for (const atom of scoped) {
    const anchors = atom.anchors?.paths ?? [];
    if (anchors.length === 0) continue;
    const matched = paths.filter((path) =>
      anchors.some((pattern) => anchorMatches(pattern, path))
    );
    if (matched.length === 0) continue;
    const asOf = factAsOf(atom);
    found.push({
      result: {
        id: atom.id,
        type: atom.type,
        tags: atom.tags,
        body: atom.body,
        confidence: atom.confidence,
        lastAccessedAt: atom.lastAccessedAt,
        score: 1,
        ...(isAgentUnreviewed(atom) ? { agentUnreviewed: true } : {}),
        ...(asOf ? { asOf } : {}),
        atomMeta: injectedAtomMeta(atom),
      },
      paths: matched,
    });
  }
  return found;
}

/**
 * Convention semantic-dedup helper. Loads the workspace's ACTIVE + DRAFT
 * conventions into a transient MiniSearch index and returns matches above
 * the same relevance gate `searchSpace` uses. Used by the proposal-side
 * convention quality gate (see `suggestConventionProxy`) to reject
 * duplicates before they ever land as DRAFT.
 *
 * Index is built per call; we don't cache it because convention bodies
 * are short, the per-workspace count is small (≤ low hundreds in v1),
 * and the dedup call site is itself infrequent.
 */
export async function findSimilarConventions(
  this: KnowledgeGraphService,
  args: {
    prisma: PrismaLike;
    workspaceId: string;
    body: string;
    limit?: number;
    /**
     * `'ingestion'` (default) uses MIN_SEARCH_SCORE - strict, suitable for
     * dedup-before-create. `'emergence'` uses MIN_EMERGENCE_SCORE - looser,
     * suitable for paraphrase clustering when N different people independently
     * record the same rule. Defaulted to `'ingestion'` so existing callers
     * stay byte-identical.
     */
    mode?: RelevanceMode;
  }
): Promise<Array<{ id: string; body: string; status: string; score: number }>> {
  const { prisma, workspaceId, body, limit, mode = 'ingestion' } = args;
  const trimmed = body.trim();
  if (trimmed.length === 0) return [];

  const conventions = (await prisma.convention.findMany({
    where: {
      workspaceId,
      status: { in: ['ACTIVE', 'DRAFT'] },
    },
    select: { id: true, body: true, status: true },
  })) as Array<{ id: string; body: string; status: string }>;
  if (conventions.length === 0) return [];

  const index = new MiniSearch<{ id: string; body: string }>({
    fields: ['body'],
    storeFields: ['id'],
    tokenize: defaultTokenize,
    processTerm: (term) => term.toLowerCase(),
  });
  index.addAll(conventions.map((c) => ({ id: c.id, body: c.body })));

  const hits = index.search(
    trimmed,
    buildMiniSearchOptions(DEFAULT_BM25_CONFIG)
  );
  if (hits.length === 0) return [];

  const cap = Math.min(limit ?? 10, 25);
  const byId = new Map(conventions.map((c) => [c.id, c]));
  const topScore = hits[0].score as number;
  const out: Array<{
    id: string;
    body: string;
    status: string;
    score: number;
  }> = [];
  for (const hit of hits) {
    if (out.length >= cap) break;
    const conv = byId.get(hit.id as string);
    if (!conv) continue;
    const score = hit.score as number;
    if (!passesRelevanceGate(score, topScore, trimmed, conv.body, mode))
      continue;
    out.push({
      id: conv.id,
      body: conv.body,
      status: conv.status,
      score,
    });
  }
  return out;
}

/**
 * Emergence-clustering helper for `record_learning`. Loads every unresolved
 * staged CONVENTION chunk in the workspace within `windowDays`, builds a
 * transient BM25 index over their content, and returns matches above the
 * loose emergence-mode relevance gate. Caller is responsible for the
 * distinct-author filter and threshold check - this helper only does
 * lexical matching.
 *
 * Returns the staged chunks themselves (not abstracted records) so the
 * caller can read `sourceSessionId`/`userId` for the author filter and
 * later mark them as consumed by the emergence fan-out.
 */
export async function findSimilarStagedConventions(
  this: KnowledgeGraphService,
  args: {
    prisma: PrismaLike;
    workspaceId: string;
    content: string;
    /**
     * Exclude this chunk id from the corpus. The emergence caller passes
     * the seed chunk's id so the seed doesn't self-match at top score and
     * push every paraphrase below the `relativeScore` gate.
     */
    excludeId?: string;
    windowDays?: number;
    limit?: number;
  }
): Promise<
  Array<{
    id: string;
    content: string;
    sourceSessionId: string;
    userId: string | null;
    createdAt: Date;
    score: number;
  }>
> {
  const { prisma, workspaceId, content, excludeId, limit } = args;
  const windowDays = args.windowDays ?? 90;
  const trimmed = content.trim();
  if (trimmed.length === 0) return [];
  if (!prisma.stagedMemoryChunk) return [];

  const cutoff = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const allChunks = (await prisma.stagedMemoryChunk.findMany({
    where: {
      workspaceId,
      kind: 'CONVENTION',
      suggestedAt: null,
      discardedAt: null,
      createdAt: { gte: cutoff },
    },
    select: {
      id: true,
      content: true,
      sourceSessionId: true,
      userId: true,
      createdAt: true,
    },
  })) as Array<{
    id: string;
    content: string;
    sourceSessionId: string;
    userId: string | null;
    createdAt: Date;
  }>;
  const chunks = excludeId
    ? allChunks.filter((c) => c.id !== excludeId)
    : allChunks;
  if (chunks.length === 0) return [];

  const index = new MiniSearch<{ id: string; body: string }>({
    fields: ['body'],
    storeFields: ['id'],
    tokenize: defaultTokenize,
    processTerm: (term) => term.toLowerCase(),
  });
  index.addAll(chunks.map((c) => ({ id: c.id, body: c.content })));

  const hits = index.search(
    trimmed,
    buildMiniSearchOptions(DEFAULT_BM25_CONFIG)
  );
  if (hits.length === 0) return [];

  const cap = Math.min(limit ?? 10, 25);
  const byId = new Map(chunks.map((c) => [c.id, c]));
  const topScore = hits[0].score as number;
  const out: Array<{
    id: string;
    content: string;
    sourceSessionId: string;
    userId: string | null;
    createdAt: Date;
    score: number;
  }> = [];
  for (const hit of hits) {
    if (out.length >= cap) break;
    const chunk = byId.get(hit.id as string);
    if (!chunk) continue;
    const score = hit.score as number;
    if (
      !passesRelevanceGate(score, topScore, trimmed, chunk.content, 'emergence')
    ) {
      continue;
    }
    out.push({ ...chunk, score });
  }
  return out;
}

/**
 * Corroboration helper for the chat-staging cron. Loads every task-source
 * atom (Task + RunOutcome) added within `windowDays`, builds a transient
 * BM25 index over their bodies, and returns the matches above the
 * relevance gate for the supplied content. Empty array means "no
 * corroboration yet" - caller may either skip or re-queue for the next
 * cron tick. Window is a sliding 14-day default.
 */
export async function findCorroboratingTaskAtoms(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    content: string;
    windowDays?: number;
    limit?: number;
  }
): Promise<
  Array<{
    id: string;
    type: string;
    body: string;
    created: string;
    score: number;
  }>
> {
  const { workspaceId, content, limit } = args;
  const windowDays = args.windowDays ?? 14;
  const trimmed = content.trim();
  if (trimmed.length === 0) return [];

  const snapshot = await this.getWorkspaceManifestSnapshot({ workspaceId });
  if (!snapshot || snapshot.atoms.length === 0) return [];

  const cutoff = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const candidates = snapshot.atoms.filter((a) => {
    if (a.reverted) return false;
    if (!isRunOutcomeAtom(a)) return false;
    return new Date(a.created) >= cutoff;
  });
  if (candidates.length === 0) return [];

  const index = new MiniSearch<{
    id: string;
    body: string;
    tagsText: string;
  }>({
    fields: ['body', 'tagsText'],
    storeFields: ['id'],
    tokenize: defaultTokenize,
    processTerm: (term) => this.normalizeTag(term),
  });
  index.addAll(
    candidates.map((a) => ({
      id: a.id,
      body: a.body,
      tagsText: searchableTagsText(a.tags),
    }))
  );

  const hits = index.search(
    trimmed,
    buildMiniSearchOptions(DEFAULT_BM25_CONFIG)
  );
  if (hits.length === 0) return [];

  const cap = Math.min(limit ?? 5, 20);
  const byId = new Map(candidates.map((a) => [a.id, a]));
  const topScore = hits[0].score as number;
  const out: Array<{
    id: string;
    type: string;
    body: string;
    created: string;
    score: number;
  }> = [];
  for (const hit of hits) {
    if (out.length >= cap) break;
    const atom = byId.get(hit.id as string);
    if (!atom) continue;
    const score = hit.score as number;
    if (!passesRelevanceGate(score, topScore, trimmed, atom.body)) continue;
    out.push({
      id: atom.id,
      type: atom.type ?? 'task',
      body: atom.body,
      created: atom.created,
      score,
    });
  }
  return out;
}
