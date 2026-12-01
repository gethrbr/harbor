// What the recall pipeline leans on: scope filters, always-on rules, restore after compaction, ordinals and the grouped render.

import { type PrismaClient } from '@prisma/client';
import MiniSearch from 'minisearch';

import {
  CITATION_ORDINAL_MAX,
  CITATION_ORDINAL_UNNUMBERED,
} from '@/lib/constants/context-budget';
import { billedPersonOf, type RecallPrincipal } from '@/lib/kg/atom-acl';
import { edgeTraversalWeight } from '@/lib/kg/graph-adjacency';
import {
  RERANK_MIN_BUDGET_MS,
  RERANK_RENDER_MARGIN_MS,
  RERANK_TIMEOUT_MS,
  RERANK_PAUSED,
  RERANK_TOP_N,
  rerankCandidates,
} from '@/lib/kg/rerank';
import { cardOf } from '@/lib/kg/rule-card';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';
import { workspacePii } from '@/lib/kg/workspace-people';
import {
  KG_LIMITS,
  type Edge,
  type KnowledgeManifest,
  type ManifestEntry,
  type OrdinalAssigner,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
  classifyTaskContext,
} from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';
import { counter, histogram } from '@/lib/utils/metrics.util';

import {
  getCachedCitationPrior,
  priorMultiplier,
} from '../citation-prior.service';
import { evaluateScopeTags } from '../scope-tags';
import {
  DEFAULT_BM25_CONFIG,
  MIN_INJECTION_COVERAGE,
  MIN_INJECTION_MATCHED_TERMS,
  SINGLE_TERM_RESIDUE_MAX_DF,
  getRerankMode,
  getRerankAbstainBelow,
  ALWAYS_ON_MAX_RULES,
  ALWAYS_ON_MAX_CHARS,
} from './config';
import type { BM25RetrievalConfig } from './config';
import {
  KG_SECTION_DEFS,
  kgTrustLead,
  kgRecallInvitation,
  KG_EXTERNAL_SOURCE_NOTE,
  KG_LOOKALIKE_NOTE,
  showsLookalike,
  KG_TRUST_PREAMBLE_MAX_COST,
} from './render';
import { buildInjectedAtomMeta } from './results';
import { INDEX_TTL_MS } from './storage';
import type { PrismaLike, IndexDoc } from './storage';
import {
  jaccard,
  buildMiniSearchOptions,
  stripTrailingDigits,
  stemmedTokenize,
  computeQueryTermIdf,
  idfWeightedCoverage,
  stalenessFactor,
  confidenceFactor,
  rankingConfidence,
  searchableTagsText,
  defaultTokenize,
  classifyQueryText,
} from './text';
import type { KnowledgeContextResult } from './types';
import type { KnowledgeGraphService } from '../knowledge-graph.service';

/**
 * Legacy buildContextForRun: space-only BM25. Used as a fallback when
 * the enhanced retrieval returns too few results (cold graph).
 */
export async function buildContextForRunLegacy(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string;
    queryHint?: string;
    charBudget: number;
    prisma?: PrismaLike;
    retrieval?: Partial<BM25RetrievalConfig>;
    /** Injectable exploration RNG (defaults to `Math.random`). */
    rng?: () => number;
    /** Inherited from `buildContextForRun`, its only caller. */
    principal: RecallPrincipal;
    /** Inherited from `buildContextForRun`, so the fallback honours the same cap. */
    maxAtoms?: number;
  }
): Promise<KnowledgeContextResult> {
  const { workspaceId, spaceId, charBudget, queryHint, principal } = args;
  const atomCap = Math.min(
    KG_LIMITS.INJECTION_TOTAL_CAP,
    args.maxAtoms ?? Number.POSITIVE_INFINITY
  );
  const retrieval: BM25RetrievalConfig = {
    ...DEFAULT_BM25_CONFIG,
    ...(args.retrieval ?? {}),
  };

  // Was `loadManifest` - the MUTATION loader - feeding a human-visible
  // injection block. That is exactly the shape invariant #3 exists to stop:
  // a second recall path that quietly skipped the filter.
  const loaded = await this.loadManifestForRecall(
    workspaceId,
    spaceId,
    principal
  );
  if (!loaded || loaded.manifest.atoms.length === 0) {
    return { block: '', chars: 0, atomIds: [] };
  }

  let query = queryHint ?? '';
  if (!query.trim()) {
    const live = loaded.manifest.atoms.filter((a) => !a.reverted);
    query = live
      .slice()
      .sort(
        (a, b) =>
          new Date(b.lastAccessedAt).getTime() -
          new Date(a.lastAccessedAt).getTime()
      )
      .slice(0, 5)
      .flatMap((a) => a.tags)
      .join(' ');
  }
  if (!query.trim()) {
    return { block: '', chars: 0, atomIds: [] };
  }

  const index = await this.getOrBuildIndex(
    workspaceId,
    spaceId,
    loaded,
    principal
  );
  const rawHits = index.search(query, buildMiniSearchOptions(retrieval));

  // Read-side task-class for outcome-conditioned trust (parity with main).
  const taskClass = classifyTaskContext({ query });
  // Exploration RNG (parity with main; defaults to Math.random).
  const rng = args.rng ?? Math.random;

  // The legacy path fires exactly when the main path (correctly) selected nothing,
  // which for an off-topic query means every candidate was gated. Without its own
  // relevance floor, legacy would resurrect the junk through weak space-manifest
  // BM25 hits. Same IDF-weighted coverage gate as the main path.
  const liveAtoms = loaded.manifest.atoms.filter((a) => !a.reverted);
  const legacyQueryTerms = [...new Set(stemmedTokenize(query))];
  const legacyDocTerms = new Map(
    liveAtoms.map((a) => [
      a.id,
      new Set([
        ...stemmedTokenize(a.body),
        ...a.tags
          .filter((t) => !t.startsWith('scope:'))
          .map((t) => stripTrailingDigits(t)),
      ]),
    ])
  );
  const legacyIdf = computeQueryTermIdf(
    [...legacyDocTerms.values()],
    legacyQueryTerms
  );
  // Same as the main path: block a single corpus-generic query term (df-based,
  // not word-count-based). A caller may pre-strip before sending, so raw word
  // count is unreliable; corpus frequency is the discriminator.
  const legacySingleTermResidueBlocked = ((): boolean => {
    if (legacyQueryTerms.length !== 1) return false;
    const term = legacyQueryTerms[0];
    let df = 0;
    for (const docTerms of legacyDocTerms.values()) {
      if (docTerms.has(term)) df += 1;
    }
    return df > SINGLE_TERM_RESIDUE_MAX_DF;
  })();
  if (legacySingleTermResidueBlocked) {
    return { block: '', chars: 0, atomIds: [] };
  }

  const byId = new Map(loaded.manifest.atoms.map((a) => [a.id, a]));
  type Scored = { entry: ManifestEntry; score: number };
  const candidates: Scored[] = [];
  for (const hit of rawHits.slice(0, 50)) {
    const entry = byId.get(hit.id as string);
    if (!entry) continue;
    if (entry.reverted) continue;
    if (entry.confidence < 0.3) continue;
    // Same composite relevance gate as the main path.
    const entryDocTerms = legacyDocTerms.get(entry.id) ?? new Set<string>();
    const entryCoverage = idfWeightedCoverage(
      legacyQueryTerms,
      legacyIdf,
      entryDocTerms
    );
    if (entryCoverage < MIN_INJECTION_COVERAGE) continue;
    const matched = legacyQueryTerms.filter((t) => entryDocTerms.has(t)).length;
    if (
      matched <
      Math.min(
        MIN_INJECTION_MATCHED_TERMS,
        Math.max(1, legacyQueryTerms.length)
      )
    )
      continue;
    const staleness = stalenessFactor(entry);
    // Fold the atom's quality into ranking (parity with main).
    candidates.push({
      entry,
      score:
        (hit.score as number) *
        staleness *
        confidenceFactor(rankingConfidence(entry, taskClass, rng)),
    });
  }
  candidates.sort((a, b) => b.score - a.score);

  const selected: ManifestEntry[] = [];
  const selectedIds = new Set<string>();
  let used = 0;
  // The one path that keeps the hand-rolled cost model, on purpose. The surfaces that
  // render through `renderGroupedOutput` use `groupedBundleCost` because they add
  // headings and bullets. This one emits `lines.join('\n')` flat, with no `- ` and no
  // `## `, so this arithmetic is exact: the `+1` per line over-charges the last
  // newline by one, which is the `\n` before the closing fence. Do not move it onto
  // the grouped helper; that would charge sections it never emits.
  const wrapperCost =
    '<knowledge_graph>\n'.length +
    '</knowledge_graph>'.length +
    // The trust preamble: see the same reservation in `buildContextForRun`.
    KG_TRUST_PREAMBLE_MAX_COST;
  const remaining = candidates.slice();

  while (remaining.length > 0 && selected.length < atomCap) {
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const c = remaining[i];
      const bonusMultiplier =
        1 +
        c.entry.edges.reduce(
          (acc, e) => acc + this.selectionEdgeBonus(e, selectedIds),
          0
        );
      const adjusted = c.score * bonusMultiplier;
      if (adjusted > bestScore) {
        bestScore = adjusted;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    const pick = remaining.splice(bestIdx, 1)[0];
    const line = this.renderAtomLine(pick.entry);
    const cost = line.length + 1;
    if (used + wrapperCost + cost > charBudget) {
      // Skip the oversized pick, do not abandon the bundle. `pick` is already spliced out
      // of `remaining`, so skipping it advances the loop and keeps best-first order: a
      // cheaper atom is only taken because a dearer, better-ranked one could not fit.
      // This is the cold-graph fallback and applies no `KG_TYPE_BUDGETS`, so `charBudget`
      // is its only binding constraint; one long atom would otherwise truncate the bundle.
      continue;
    }
    used += cost;
    selected.push(pick.entry);
    selectedIds.add(pick.entry.id);
  }

  if (selected.length === 0) {
    return { block: '', chars: 0, atomIds: [] };
  }

  const lines = selected.map((a) => this.renderAtomLine(a));
  // The legacy space-only path emits the same fence to the same
  // agents, so it carries the same preamble. A framing that holds on one
  // render path and not the other is not a framing.
  const block = `<knowledge_graph>\n${this.trustPreamble(selected)}${lines.join('\n')}\n</knowledge_graph>`;

  return {
    block,
    chars: block.length,
    atomIds: selected.map((a) => a.id),
    atoms: buildInjectedAtomMeta(selected),
  };
}

// ─────────────────── enhanced retrieval helpers ───────────────────

export function filterWorkspaceAtomsByScope(
  this: KnowledgeGraphService,
  atoms: WorkspaceManifestEntry[],
  scopeChain: {
    workspaceId: string;
    spaceId?: string;
    /**
     * Several spaces at once, for the one caller that legitimately spans them: an
     * "Everything" Ask, which reaches every space its asker belongs to. Empty or
     * absent leaves `spaceId` the sole space rung. Space-scoped conventions live
     * in the workspace manifest behind a `scope:project:` tag, and the per-space
     * manifests hold task, doc and run-outcome atoms, so a fan-out of `searchSpace`
     * calls would reach none of them.
     */
    spaceIds?: readonly string[];
  }
): WorkspaceManifestEntry[] {
  return atoms.filter((atom) => {
    if (atom.reverted) return false;

    // Read all of the atom's `scope:` tags, not the first one. An atom
    // carrying a second `scope:project:` tag under a `.find()` loses reach
    // silently (no error, no warning, one tag wins and the rest are invisible).
    // The precedence (personal wins, spaces are
    // additive, unknown fails closed) is stated once in `./scope-tags`.
    const decision = evaluateScopeTags(atom.tags, scopeChain);
    if (decision.unrecognizedTag) {
      // Fail closed on an unrecognized scope
      // tag. A `scope:` prefix we don't understand is an explicit (if malformed)
      // narrowing signal, not a license to inject workspace-wide. Scope tags are
      // server-generated, so a hit here means a bug or a forged atom: warn
      // loudly rather than silently leaking it.
      logger.warn(
        '[kg] filterWorkspaceAtomsByScope: dropping atom with unrecognized scope tag',
        { atomId: atom.id, scopeTag: decision.unrecognizedTag }
      );
      return false;
    }
    return decision.allowed;
  });
}

export function countByType(
  this: KnowledgeGraphService,
  atoms: Array<{ type: string }>
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const a of atoms) {
    counts[a.type] = (counts[a.type] ?? 0) + 1;
  }
  return counts;
}

export function scoreByTagOverlap(
  this: KnowledgeGraphService,
  atoms: WorkspaceManifestEntry[],
  taskTags: string[],
  taskClass?: string,
  rng: () => number = Math.random
): Array<{ entry: ManifestEntry; score: number }> {
  const taskTagSet = new Set(taskTags);
  const scored: Array<{ entry: ManifestEntry; score: number }> = [];

  for (const atom of atoms) {
    if (atom.confidence < 0.3) continue;
    const contentTags = atom.tags.filter((t) => !t.startsWith('scope:'));
    const matchedTags =
      taskTagSet.size > 0 ? contentTags.filter((t) => taskTagSet.has(t)) : [];
    const hasOverlap = matchedTags.length > 0;
    const baseMult = hasOverlap ? 1.0 : 0.3;
    if (hasOverlap) {
      logger.info(
        `[kg] short atom TAG MATCH: ${atom.id} matched=[${matchedTags.join(',')}] atomTags=[${contentTags.join(',')}]`
      );
    }
    const staleness = stalenessFactor(atom);
    // Short atoms fold quality in linearly (no `confidenceFactor` curve).
    // `rankingConfidence` is `confidence` verbatim when cold or flag-off, else
    // the earned outcome-trust lower bound or a Thompson draw.
    scored.push({
      entry: atom as ManifestEntry,
      score: baseMult * rankingConfidence(atom, taskClass, rng) * staleness,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored;
}

export function classifyQuery(
  this: KnowledgeGraphService,
  query: string
): string[] {
  return classifyQueryText(query);
}

/**
 * KG_CITED_ATOMS: compute what the pooled, query-conditional prior would have
 * ranked, and log the difference. Ranks nothing; it runs alongside the real ranking
 * and is diffed offline, so it needs no gate.
 *   1. It cannot change the bundle: it runs after `block` is rendered and only reads
 *      `selected`.
 *   2. It never throws or blocks meaningfully; failures increment a counter.
 *   3. Off is structural: no observations means `fitted === 0`, so every multiplier
 *      is 1.0 and no reorder is representable.
 *   4. Always-on atoms are not passed in, and are excluded from the fit.
 */
export async function shadowRankByCitationPrior(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    query: string;
    selected: readonly ManifestEntry[];
    selectedScores: readonly number[];
    prisma?: PrismaLike;
  }
): Promise<void> {
  const { workspaceId, query, selected, selectedScores, prisma } = args;

  // Nothing to reorder below two atoms, and the common bundle is 1–6.
  if (selected.length < 2 || selected.length !== selectedScores.length) {
    return;
  }
  if (!prisma || !('citationObservation' in prisma)) return;

  try {
    // One documented widening. `PrismaLike` is the narrow structural shape
    // this service asks its callers for; the guard above is what establishes
    // that the real client (which owns the observation table) is behind it.
    const client = prisma as unknown as PrismaClient;
    const prior = await getCachedCitationPrior(client, workspaceId);
    if (prior.fitted === 0) {
      counter('kg.citation.shadow', { workspaceId, state: 'cold' });
      return;
    }

    const queryClasses = classifyQueryText(query);
    const scored = selected.map((entry, i) => ({
      id: entry.id,
      type: entry.type,
      realRank: i,
      shadowScore:
        selectedScores[i] *
        priorMultiplier(prior, {
          queryClasses,
          atomType: entry.type,
        }),
    }));

    const shadowOrder = [...scored].sort(
      (a, b) => b.shadowScore - a.shadowScore
    );
    const reordered = shadowOrder.some((s, i) => s.realRank !== i);

    counter('kg.citation.shadow', {
      workspaceId,
      state: reordered ? 'reordered' : 'same',
    });

    logger.info('[kg] citation-prior shadow', {
      workspaceId,
      queryClasses,
      fittedObservations: prior.fitted,
      reordered,
      realOrder: scored.map((s) => `${s.type}:${s.id.slice(0, 18)}`),
      shadowOrder: shadowOrder.map((s) => `${s.type}:${s.id.slice(0, 18)}`),
    });
  } catch (error) {
    counter('kg.citation.shadow', { workspaceId, state: 'unavailable' });
    logger.warn('[kg] citation-prior shadow failed (non-blocking)', {
      workspaceId,
      error: error instanceof Error ? error.message : 'unknown',
    });
  }
}

export function getOrBuildMergedIndex(
  this: KnowledgeGraphService,
  workspaceId: string,
  spaceId: string | null,
  wsLoaded: { manifest: WorkspaceKnowledgeManifest; etag: string } | null,
  projLoaded: { manifest: KnowledgeManifest; etag: string } | null,
  principal: RecallPrincipal
): MiniSearch<IndexDoc> {
  // A no-space build (workspace atoms only) gets its own cache key so it
  // never collides with a space-scoped index.
  const spaceTag = spaceId ?? 'none';
  // The principal is part of the key, as in `getOrBuildIndex`. The index is built from
  // a manifest already filtered for one person, so caching it workspace-wide would let
  // the next person search a narrower corpus than their own: nothing leaks, but a
  // person with less access could knock their atoms out of the top 50 of someone with more access.
  // `invalidateIndex` deletes this cache by the `${workspaceId}/` prefix, so it still
  // reaches every per-principal variant.
  const cacheKey = `${workspaceId}/${spaceTag}@merged|${this.principalCacheKey(principal)}`;
  const wsEtag = wsLoaded?.etag ?? '';
  const projEtag = projLoaded?.etag ?? '';
  const cached = this.mergedIndexCache.get(cacheKey);
  const fresh =
    cached &&
    cached.wsEtag === wsEtag &&
    cached.projEtag === projEtag &&
    Date.now() - cached.builtAt.getTime() < INDEX_TTL_MS;
  if (fresh) {
    counter('kg.merged_index.cache_hit', { spaceId: spaceTag });
    return cached.index;
  }
  counter('kg.merged_index.cache_miss', { spaceId: spaceTag });

  const index = new MiniSearch<IndexDoc>({
    fields: ['body', 'tagsText'],
    storeFields: ['id'],
    tokenize: defaultTokenize,
    processTerm: (term) => this.normalizeTag(term),
  });

  const docs: IndexDoc[] = [];

  // Namespaced (`scope:*`, `kind:*`) tags are routing metadata, not searchable
  // content -- the tokenizer would otherwise index `scope:workspace` as the
  // tokens `scope` and `workspace`, and `kind:convention` as `kind` and
  // `convent`. See `searchableTagsText` for the measurement and for why a
  // colon is an exact test rather than a heuristic.
  if (wsLoaded) {
    for (const a of wsLoaded.manifest.atoms) {
      if (a.reverted) continue;
      docs.push({
        id: a.id,
        body: a.body,
        tagsText: searchableTagsText(a.tags),
      });
    }
  }
  if (projLoaded) {
    for (const a of projLoaded.manifest.atoms) {
      if (a.reverted) continue;
      docs.push({
        id: a.id,
        body: a.body,
        tagsText: searchableTagsText(a.tags),
      });
    }
  }

  index.addAll(docs);

  this.mergedIndexCache.set(cacheKey, {
    index,
    wsEtag,
    projEtag,
    builtAt: new Date(),
  });
  return index;
}

export function computeCrossManifestEdges(
  this: KnowledgeGraphService,
  workspaceCandidates: ManifestEntry[],
  spaceCandidates: ManifestEntry[]
): Map<string, Edge[]> {
  const result = new Map<string, Edge[]>();
  if (workspaceCandidates.length === 0 || spaceCandidates.length === 0) {
    return result;
  }

  const createdAt = new Date().toISOString();

  for (const ws of workspaceCandidates) {
    const wsTags = new Set(ws.tags.filter((t) => !t.startsWith('scope:')));
    if (wsTags.size === 0) continue;

    for (const proj of spaceCandidates) {
      const projTags = new Set(proj.tags);
      const overlap = jaccard(wsTags, projTags);
      if (overlap < 0.15) continue;

      const wsEdges = result.get(ws.id) ?? [];
      wsEdges.push({
        targetId: proj.id,
        type: 'tag-overlap',
        weight: overlap,
        createdAt,
      });
      result.set(ws.id, wsEdges);

      const projEdges = result.get(proj.id) ?? [];
      projEdges.push({
        targetId: ws.id,
        type: 'tag-overlap',
        weight: overlap,
        createdAt,
      });
      result.set(proj.id, projEdges);
    }
  }

  return result;
}

/**
 * The in-scope standing directives, oldest first: the set the caps then cut down.
 * One definition, two callers: the selector that applies the caps and the per-repo
 * preview that reports what they removed, so the page's "pinned 12 · injected 5"
 * cannot disagree with the block. Oldest-first keeps the injected set stable
 * between turns, so a newly pinned rule cannot displace one the agent has been
 * following all session.
 */
export function pinnedAlwaysOnAtoms(
  this: KnowledgeGraphService,
  scopedAtoms: WorkspaceManifestEntry[]
): WorkspaceManifestEntry[] {
  return scopedAtoms
    .filter((a) => a.alwaysInject === true && !a.reverted)
    .sort(
      (a, b) => new Date(a.created).getTime() - new Date(b.created).getTime()
    );
}

/**
 * Pick the in-scope always-on directives to force-inject. Input is already
 * scope-filtered (`filterWorkspaceAtomsByScope`), so isolation is intact -
 * this only selects `alwaysInject` rows, orders them deterministically
 * (oldest first, so the set doesn't churn between turns), and caps count +
 * chars so an over-pinned workspace can't flood every session.
 */
/**
 * The graph bonus for one edge: how much an already-selected neighbour lifts a
 * candidate's score. It prices a link by its kind, not by the edge's persisted
 * weight: ingest stamps an N-chunk document as a complete graph of `related-to`
 * edges at a flat 0.5, so weight alone would let sibling chunks compound each
 * other. `edgeTraversalWeight` keeps causal and structural edges (`resolved`,
 * `parent-of` 1.0) at full strength and damps resemblance (`related-to`,
 * `tag-overlap` 0.4). A kind absent from `EDGE_BONUS_WEIGHTS` scores 0, failing
 * closed. Not `expansionEdgeWeight`: re-weighting an atom that cleared a floor is a
 * different act from walking to one that never faced it.
 */
export function selectionEdgeBonus(
  this: KnowledgeGraphService,
  edge: Edge,
  selectedIds: Set<string>
): number {
  if (!selectedIds.has(edge.targetId)) return 0;
  return 0.1 * edge.weight * edgeTraversalWeight(edge.type);
}

export function selectAlwaysOnAtoms(
  this: KnowledgeGraphService,
  scopedAtoms: WorkspaceManifestEntry[],
  /** Per-line `[#n]` width to charge against `ALWAYS_ON_MAX_CHARS`, so the
   * standing-directive sub-cap enforces the width actually rendered. 0 when
   * this bundle renders unnumbered. */
  ordinalReserve = 0
): WorkspaceManifestEntry[] {
  const pinned = this.pinnedAlwaysOnAtoms(scopedAtoms);
  const out: WorkspaceManifestEntry[] = [];
  let chars = 0;
  for (const atom of pinned) {
    if (out.length >= ALWAYS_ON_MAX_RULES) break;
    const cost = this.renderAtomLine(atom).length + 1 + ordinalReserve;
    if (chars + cost > ALWAYS_ON_MAX_CHARS) break;
    chars += cost;
    out.push(atom);
  }
  return out;
}

/**
 * Re-render a set of atoms this session was already served, with the numbers it
 * already saw. Restoration, not retrieval: after a host compacts a session there is
 * no useful query, so `readSessionServedSet` supplies what the agent was holding.
 * Ordinals come in and are not re-issued, so `harbor-applied: #3` keeps naming the
 * same atom. The manifest read is the ACL: anything revoked, deleted or hidden from
 * this person does not come back. There is no hygiene or scope filter, since the
 * atom already entered a bundle, except the reader: a restore serves only what it
 * passes, and nothing without a verdict (see `judgeRestoredAtoms`). An empty result
 * (chars 0) means the caller 204s.
 */
export async function restoreServedContext(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    /** Scope the atoms were served in, from the served-set rows. */
    spaceId?: string | null;
    /** De-duplicated served atoms, in the order they were served. */
    atomIds: readonly string[];
    /** Parallel to `atomIds`; `0` renders unnumbered. */
    ordinals?: readonly number[];
    charBudget: number;
    /** Required: see `loadManifestForRecall`. */
    principal: RecallPrincipal;
    citationPrompt?: string;
    /** The prompt that noticed the compaction. The reader judges against it. */
    query?: string;
    /** The turn before it, for the reader only, as on a ranked recall. */
    conversation?: string;
    /** Epoch ms the caller stops waiting. The reader spends what is left. */
    deadlineAt?: number;
  }
): Promise<KnowledgeContextResult & { readerDropped?: number }> {
  const { workspaceId, spaceId, charBudget, principal, citationPrompt } = args;
  if (args.atomIds.length === 0) {
    return { block: '', chars: 0, atomIds: [] };
  }

  const [wsLoaded, projLoaded] = await Promise.all([
    this.loadWorkspaceManifestForRecall(workspaceId, principal).catch(
      () => null
    ),
    spaceId
      ? this.loadManifestForRecall(workspaceId, spaceId, principal).catch(
          () => null
        )
      : Promise.resolve(null),
  ]);

  const byId = new Map<string, ManifestEntry>();
  for (const atom of projLoaded?.manifest.atoms ?? []) byId.set(atom.id, atom);
  for (const atom of wsLoaded?.manifest.atoms ?? []) {
    if (!byId.has(atom.id)) byId.set(atom.id, atom);
  }

  const servedOrdinal = new Map<string, number>();
  args.atomIds.forEach((id, i) => {
    const n = args.ordinals?.[i];
    if (typeof n === 'number') servedOrdinal.set(id, n);
  });

  // Priced by rendering, like the ranked path - this surface emits the same
  // grouped block, so it owes the same headings and bullets the hand-rolled
  // model left out. See `groupedBundleCost`.

  const visible = args.atomIds.flatMap((id) => {
    const atom = byId.get(id);
    return atom ? [atom] : [];
  });
  const passed = await this.judgeRestoredAtoms({
    workspaceId,
    query: args.query ?? '',
    conversation: args.conversation,
    deadlineAt: args.deadlineAt,
    atoms: visible,
    billedTo: billedPersonOf(principal),
  });
  const readerDropped =
    passed === null ? undefined : visible.length - passed.size;

  const selected: ManifestEntry[] = [];
  const keptIds: string[] = [];
  const keptOrdinals: number[] = [];
  for (const atomId of args.atomIds) {
    const atom = byId.get(atomId);
    if (!atom) continue; // revoked, deleted, or hidden from this person - see above.
    if (passed && !passed.has(atomId)) continue; // the reader said no.
    const ordinal = servedOrdinal.get(atomId);
    // Priced with the REAL numbers, not a reservation: this path re-serves a
    // set that was already numbered, so there is nothing to guess and no
    // reason to over-reserve five chars an atom on the one surface whose
    // failure the user cannot see.
    const projected = this.groupedBundleCost(
      [...selected, atom],
      this.ordinalMap(
        [...keptIds, atomId],
        [...keptOrdinals, ordinal ?? CITATION_ORDINAL_UNNUMBERED]
      ),
      citationPrompt
    );
    // Skip an oversized atom rather than abandoning the restore: a `break` here would
    // let one long rule at the head of the served set silently restore nothing, on the
    // one path whose failure the user cannot see.
    if (projected > charBudget) continue;
    selected.push(atom);
    keptIds.push(atomId);
    keptOrdinals.push(ordinal ?? CITATION_ORDINAL_UNNUMBERED);
  }

  if (selected.length === 0) {
    return { block: '', chars: 0, atomIds: [], readerDropped };
  }

  const block = this.renderGroupedOutput(
    selected,
    this.ordinalMap(keptIds, keptOrdinals),
    citationPrompt
  );
  return {
    block,
    chars: block.length,
    atomIds: keptIds,
    ordinals: keptOrdinals,
    atoms: buildInjectedAtomMeta(selected),
    readerDropped,
  };
}

/**
 * The reader's verdict on a restore: which served atoms still pass the bar against
 * the prompt that noticed the compaction and the turn before it.
 *
 * Returns the ids that passed, an empty set when there is no verdict (no time left,
 * a miss, nothing to judge against), or `null` when the reader is not live with a
 * bar or the spend gate paused it, in which case the restore ships as served. No
 * verdict means nothing, not everything, as with `requireReaderVerdict` on a prompt
 * recall: an atom nobody read must not be waved through by a timeout.
 */
export async function judgeRestoredAtoms(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    query: string;
    conversation?: string;
    deadlineAt?: number;
    atoms: readonly ManifestEntry[];
    /** The person whose prompt this is; the owner pays when absent. */
    billedTo?: string;
  }
): Promise<ReadonlySet<string> | null> {
  const abstainBelow = getRerankAbstainBelow();
  if (getRerankMode() !== 'live' || abstainBelow === null) return null;
  if (args.atoms.length === 0) return new Set();

  const withhold = (state: 'deadline' | 'miss'): ReadonlySet<string> => {
    counter('kg.rerank.unjudged_withheld', { state, surface: 'restore' });
    logger.info('[kg] restore: no verdict, withholding the served set', {
      state,
      withheld: args.atoms.length,
    });
    return new Set();
  };

  // With no prompt there is no task to read the atoms against. The hook
  // always sends one on a restore, so this is a malformed request.
  const query = args.query.trim();
  if (!query) return withhold('miss');

  const budgetMs =
    args.deadlineAt === undefined
      ? RERANK_TIMEOUT_MS
      : Math.min(
          RERANK_TIMEOUT_MS,
          args.deadlineAt - Date.now() - RERANK_RENDER_MARGIN_MS
        );
  if (budgetMs < RERANK_MIN_BUDGET_MS) return withhold('deadline');

  // A served set past the reader's head is rare (a long session, many
  // shifts). What the reader never saw is dropped, as on the ranked path.
  const head = args.atoms.slice(0, RERANK_TOP_N);
  const startedAt = Date.now();
  const signal = AbortSignal.timeout(budgetMs);
  const verdict = await rerankCandidates({
    query,
    conversation: args.conversation,
    candidates: head.map((atom) => ({
      id: atom.id,
      type: atom.type,
      body: atom.body,
      card: cardOf(atom),
    })),
    meter: await this.rerankMeter(args.workspaceId, args.billedTo),
    pii: await workspacePii(args.workspaceId),
    signal,
  });
  const rerankMs = Date.now() - startedAt;
  const paused = verdict === RERANK_PAUSED;
  const relevance = paused ? null : verdict;
  histogram('kg.rerank.ms', rerankMs, {
    state: relevance ? 'live' : paused ? 'paused' : 'miss',
    surface: 'restore',
  });
  if (paused) {
    // The gate refused to pay, which is not the reader failing to read. The
    // set ships as served, exactly as when the reader is off: an agent whose
    // workspace is over budget keeps the rules it already had.
    counter('kg.rerank.paused', { surface: 'restore' });
    logger.info(
      '[kg] restore: reader paused by the spend gate, serving the set as served',
      { atoms: args.atoms.length }
    );
    return null;
  }
  if (!relevance) return withhold('miss');

  const bar = abstainBelow / 10;
  const passed = new Set(
    head
      .filter((atom) => (relevance.get(atom.id) ?? 0) >= bar)
      .map((atom) => atom.id)
  );
  counter('kg.rerank.abstained', {
    mode: 'live',
    state:
      passed.size === args.atoms.length
        ? 'none'
        : passed.size === 0
          ? 'emptied'
          : 'filtered',
    surface: 'restore',
  });
  logger.info('[kg] restore: reader', {
    served: head.map((atom) => atom.id),
    // 0-10, in served order, so a kept or dropped atom can be checked.
    scores: head.map(
      (atom) => Math.round((relevance.get(atom.id) ?? 0) * 100) / 10
    ),
    kept: passed.size,
    dropped: args.atoms.length - passed.size,
    durationMs: rerankMs,
  });
  return passed;
}

/**
 * Render an always-on-only result: used when the ranked recall is suppressed
 * (low-signal turn) or admits nothing, but in-scope standing directives exist.
 *
 * These early-return paths are as much a served set as the ranked one, so they
 * number their atoms too, or a low-signal turn would opt out of the citation loop.
 */
export async function renderAlwaysOnOnly(
  this: KnowledgeGraphService,
  alwaysOnAtoms: WorkspaceManifestEntry[],
  assignOrdinals?: OrdinalAssigner,
  citationPrompt?: string
): Promise<KnowledgeContextResult> {
  const atomIds = alwaysOnAtoms.map((a) => a.id);
  const ordinals = await this.resolveOrdinals(atomIds, assignOrdinals);
  const block = this.renderGroupedOutput(
    alwaysOnAtoms,
    this.ordinalMap(atomIds, ordinals),
    citationPrompt
  );
  return {
    block,
    chars: block.length,
    atomIds,
    ...(ordinals ? { ordinals } : {}),
    atoms: buildInjectedAtomMeta(alwaysOnAtoms),
  };
}

/**
 * Run the caller's ordinal assigner, or `undefined` when this bundle renders
 * unnumbered. Best-effort by contract: an assigner that rejects, or
 * returns an array that doesn't line up with the atoms, degrades to today's
 * output rather than mis-numbering it - a `[#7]` on the wrong fact would
 * resolve a citation to an atom the agent never read.
 */
export async function resolveOrdinals(
  this: KnowledgeGraphService,
  atomIds: string[],
  assignOrdinals?: OrdinalAssigner
): Promise<number[] | undefined> {
  if (!assignOrdinals || atomIds.length === 0) return undefined;
  try {
    const ordinals = await assignOrdinals(atomIds);
    if (ordinals.length !== atomIds.length) {
      logger.warn('[kg] ordinal assigner returned a mismatched length', {
        atomIds: atomIds.length,
        ordinals: ordinals.length,
      });
      return undefined;
    }
    return ordinals;
  } catch (err) {
    logger.warn('[kg] ordinal assignment failed (non-blocking)', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    return undefined;
  }
}

/** Pair parallel `atomIds`/`ordinals` arrays into the render-time lookup. */
export function ordinalMap(
  this: KnowledgeGraphService,
  atomIds: string[],
  ordinals?: number[]
): Map<string, number> | undefined {
  if (!ordinals) return undefined;
  const map = new Map<string, number>();
  atomIds.forEach((id, i) => map.set(id, ordinals[i]));
  return map;
}

/**
 * What the instruction line costs the budget: the text plus its trailing
 * newline, or 0 when it isn't rendering. One helper so the charge and the
 * render can't disagree about the width.
 */
export function citationPromptCost(
  this: KnowledgeGraphService,
  citationPrompt?: string
): number {
  return citationPrompt ? citationPrompt.length + 1 : 0;
}

/**
 * The trust preamble for a bundle, sized to what actually rendered.
 * One helper so the render and the budget charge cannot disagree.
 */
export function trustPreamble(
  this: KnowledgeGraphService,
  selected: ManifestEntry[],
  lean = false
): string {
  const hasExternal = selected.some(
    (a) => a.provenance?.origin === 'connector'
  );
  // A block the hook hands over as "the rules bound to this file" or "what was
  // recorded about `term`" already says what it is in its own lead line, and the
  // session's first prompt carried the lead and the recall offer; repeating both on
  // every file open and grep would dominate the block. The external-source note stays:
  // like it, this describes a mark on the page, only when one is there.
  const lookalike = selected.some(showsLookalike)
    ? `${KG_LOOKALIKE_NOTE}\n`
    : '';
  if (lean)
    return (hasExternal ? `${KG_EXTERNAL_SOURCE_NOTE}\n` : '') + lookalike;
  // The recall offer is UNCONDITIONAL, unlike the external-source note beside
  // it. That note describes a marker on the page and must not be served when
  // the marker is absent; this one describes a door that is open on
  // every bundle, and is most load-bearing precisely on the thin ones - where
  // there is least on the page to suggest asking again would help.
  return (
    (hasExternal
      ? `${kgTrustLead()}\n${kgRecallInvitation()}\n${KG_EXTERNAL_SOURCE_NOTE}\n`
      : `${kgTrustLead()}\n${kgRecallInvitation()}\n`) + lookalike
  );
}

/**
 * What `renderGroupedOutput` will actually cost for a candidate selection.
 *
 * Selection must price the block that is rendered, not a hand-built model of it. The
 * grouped renderer adds a `- ` bullet per line, a `## <title>\n` heading per section
 * (the longest is 65 chars), the `\n\n` between sections and the `\n` before the
 * closing fence. This renders the candidates and returns the length, so charge and
 * render cannot disagree. Two things are reserved because selection runs before they
 * are known, and both reserve upward so the block under-fills rather than overruns:
 * ordinals (`CITATION_ORDINAL_MAX` per atom) and the trust preamble (up to
 * `KG_TRUST_PREAMBLE_MAX_COST`, in case a connector atom is picked).
 */
/**
 * The ordinal map to PRICE a bundle with when the real numbers do not exist
 * yet: every atom at `CITATION_ORDINAL_MAX`, the widest that can render.
 * `undefined` when this bundle renders unnumbered - costing an unnumbered
 * block for `[#n]` prefixes would reserve budget nothing ever spends.
 */
export function reservedOrdinals(
  this: KnowledgeGraphService,
  selected: ManifestEntry[],
  ordinalReserve: number
): Map<string, number> | undefined {
  if (ordinalReserve <= 0) return undefined;
  return new Map(selected.map((a) => [a.id, CITATION_ORDINAL_MAX]));
}

export function groupedBundleCost(
  this: KnowledgeGraphService,
  selected: ManifestEntry[],
  ordinals: Map<string, number> | undefined,
  citationPrompt?: string,
  /**
   * Atoms that could still JOIN `selected` on a later iteration. Supplying it
   * lets the preamble be priced at what this bundle will actually render;
   * omitting it reserves the maximum, which is always safe and sometimes
   * wasteful. See below.
   */
  pending?: readonly ManifestEntry[],
  /** Price the lean render: the act channel and the tool pull. */
  lean = false
): number {
  if (selected.length === 0) return 0;
  const rendered = this.renderGroupedOutput(
    selected,
    ordinals,
    citationPrompt,
    lean
  );
  // A lean block reserves nothing. The external-source note is the only
  // preamble line it can gain, and a pick that brings it is priced with it,
  // since every pick prices the whole block it would render. The reserve
  // below cost the 700-char pull 241 chars whenever a connector fact was
  // still a candidate, which left room for no fact at all.
  if (lean) return rendered.length;
  // Reserve the second preamble line only while it can still be earned.
  // `trustPreamble` adds `KG_EXTERNAL_SOURCE_NOTE` (~240 chars) when a
  // connector-sourced atom survives, which selection cannot know until it ends, so
  // the max is held open. Holding it open unconditionally would charge every
  // all-internal bundle for a line it never prints, so when no candidate left in play
  // is connector-sourced the preamble is final and nothing is reserved.
  const canStillGrow =
    pending === undefined ||
    pending.some((a) => a.provenance?.origin === 'connector');
  // The look-alike note is in the measured render already, so it joins the maximum too:
  // the reserve stays the room the external-source note may still take.
  const lookalikeCost = selected.some(showsLookalike)
    ? KG_LOOKALIKE_NOTE.length + 1
    : 0;
  const preambleReserve = canStillGrow
    ? Math.max(
        0,
        KG_TRUST_PREAMBLE_MAX_COST +
          lookalikeCost -
          this.trustPreamble(selected).length
      )
    : 0;
  return rendered.length + preambleReserve;
}

export function renderGroupedOutput(
  this: KnowledgeGraphService,
  selected: ManifestEntry[],
  ordinals?: Map<string, number>,
  citationPrompt?: string,
  /** Act channel (anchored file, lookup term): no trust lead or recall offer. */
  lean = false
): string {
  const groups: Record<string, ManifestEntry[]> = {
    alwaysOn: [],
    conventions: [],
    pastWork: [],
    codebase: [],
  };

  for (const atom of selected) {
    // Always-on directives render first, in their own section, regardless of
    // atom type - they are standing policy, not context recalled for this turn.
    if (atom.alwaysInject === true) {
      groups.alwaysOn.push(atom);
      continue;
    }
    switch (atom.type) {
      case 'convention':
      case STORED_FACT_ATOM_TYPE:
        groups.conventions.push(atom);
        break;
      case 'run-outcome':
        groups.pastWork.push(atom);
        break;
      case 'memory-chunk':
        groups.codebase.push(atom);
        break;
    }
  }

  const sections: string[] = [];

  // KG_SECTION_DEFS is module-level so `scrubForKgBlock` can derive the
  // reserved-heading check from the same list that emits the headings -
  // adding a section can never leave its title forgeable.
  for (const { key, title } of KG_SECTION_DEFS) {
    const atoms = groups[key];
    if (atoms.length === 0) continue;
    const lines = atoms.map(
      (a) => `- ${this.renderAtomLine(a, ordinals?.get(a.id))}`
    );
    sections.push(`## ${title}\n${lines.join('\n')}`);
  }

  // The instruction rides the block header, and only when a number actually rendered.
  // It can fail after the budget was charged: a degraded assigner (`ordinals`
  // undefined) or a session past `CITATION_ORDINAL_MAX` (every entry the unnumbered
  // sentinel). The block then under-fills, the safe direction, but must never ask the
  // agent to cite numbers that are not on the page.
  const rendersAnyOrdinal =
    ordinals !== undefined &&
    selected.some(
      (a) => (ordinals.get(a.id) ?? 0) > CITATION_ORDINAL_UNNUMBERED
    );
  const header =
    citationPrompt && rendersAnyOrdinal ? `${citationPrompt}\n` : '';
  // The trust preamble leads, ahead of the citation instruction: it
  // frames everything below it, including that instruction.
  const preamble = this.trustPreamble(selected, lean);
  return `<knowledge_graph>\n${preamble}${header}${sections.join('\n\n')}\n</knowledge_graph>`;
}
