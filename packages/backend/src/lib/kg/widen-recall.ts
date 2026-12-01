/**
 * The widened recall, shared by every recall surface that
 * widens past its resolved Space (`get_knowledge` over MCP, and
 * `POST /context/agent/recall`).
 *
 * One implementation, because a support bot and a coding agent holding the
 * same key should not get different answers to the same question: a caller
 * that sends no repo gets the workspace's rules on either surface. What each
 * surface still owns is what is genuinely its own: which Spaces the caller may
 * be answered from, and whether it numbers what it serves.
 */

import type { RecallPrincipal } from '@/lib/kg/atom-acl';
import { UNRANKED } from '@/lib/kg/retrieval-rank';
import type { DisputedRule } from '@/lib/types/knowledge-graph';
import type {
  KnowledgeGraphService,
  KnowledgeSearchOutcome,
  KnowledgeSearchResult,
} from '@/services/knowledge-graph.service';
import {
  EMPTY_SEARCH_OUTCOME,
  mergeSearchOutcomes,
} from '@/services/knowledge-graph.service';

/**
 * When a recall widens past its resolved Space.
 *
 * This is what `harbor_search_knowledge` was for. The tool is gone, and
 * the one ability it had that this path did not is being kept: it searched
 * every Space the caller belongs to, while a recall is scoped to the Space the
 * repo resolves to. On a cross-functional brain that gap is the whole point:
 * a convention living in the Design Space is invisible to an engineer recalling
 * from the Eng Space, and *"ask rather than guess"* was the second tool's only
 * real job.
 *
 * An escalation, not a mode. It fires only when the scoped pass came back
 * thin, so a healthy recall is byte-identical to what it served before and pays
 * nothing: no extra query, no extra characters. A flag would have put the
 * choice back on the model, which is the thing the fold removed.
 */
export const WIDEN_RECALL_FLOOR = 3;

/** Never more than this many widened atoms, however thin the scoped pass was. */
export const WIDEN_RECALL_MAX_ATOMS = 5;

/**
 * …and never more than this many characters of them. The scoped pass is budgeted
 * at 2000; an unbudgeted widening would let the cheap half of the block crowd out
 * the ranked half on exactly the sessions that recalled least.
 */
const WIDEN_RECALL_CHAR_BUDGET = 1200;

/**
 * Trim a widened result set to both caps, longest-tail-first out.
 *
 * `maxAtoms` can only lower the atom cap, never raise it: it is how a caller
 * with its own served-set limit keeps the total inside that limit.
 */
function withinWidenBudget(
  rows: readonly KnowledgeSearchResult[],
  maxAtoms: number = WIDEN_RECALL_MAX_ATOMS
): KnowledgeSearchResult[] {
  const atomCap = Math.min(maxAtoms, WIDEN_RECALL_MAX_ATOMS);
  const kept: KnowledgeSearchResult[] = [];
  let chars = 0;
  for (const row of rows) {
    if (kept.length >= atomCap) break;
    const cost = row.body.length + row.tags.join(',').length + 16;
    if (chars + cost > WIDEN_RECALL_CHAR_BUDGET) continue;
    kept.push(row);
    chars += cost;
  }
  return kept;
}

/**
 * BM25 across every Space this caller belongs to, in one
 * place.
 *
 * **Extracted because it has more than one caller, and two copies of a SCOPE
 * rule is the defect this repo has already hit twice** (the `figma`
 * allowlist that 403'd for years, and the two hand-copied provider tables in
 * `tools/index.ts`). The harness's `/search-knowledge` (cloud) uses it;
 * `get_knowledge` and the agent API call it through {@link searchWiderRecall}
 * to widen when their own scoped pass comes back thin. If those ever disagreed
 * about how a Space list is searched, the quieter one would be wrong and
 * nothing would say so. The list itself is the caller's: each surface names
 * the Spaces its caller may be answered from.
 *
 * `scopeSpaceId` vs `scopeSpaceIds` is not redundancy. Without the second
 * one, rung 4 of `evaluateScopeTags` denies every space-scoped atom on a
 * caller who named no space, so a default search returns nothing at all.
 * The `searchSpace` fan-out does not cover it: those calls read the space
 * manifests, while a `scope:project:` convention lives in the workspace
 * manifest and is reachable only through this filter.
 */
export async function searchAcrossScope(args: {
  kg: KnowledgeGraphService;
  workspaceId: string;
  query: string;
  tags?: string[];
  limit?: number;
  spaceId?: string;
  spaceIds: readonly string[];
  principal: RecallPrincipal;
  cap: number;
  /** Attach `atomMeta` to every result, for a surface that lists atoms. */
  withAtomMeta?: boolean;
}): Promise<KnowledgeSearchOutcome> {
  const {
    kg,
    workspaceId,
    query,
    tags,
    limit,
    spaceId,
    spaceIds,
    principal,
    cap,
    withAtomMeta,
  } = args;

  const [wsResults, ...spaceResults] = await Promise.all([
    kg
      .searchWorkspace({
        workspaceId,
        query,
        tags,
        limit,
        principal,
        scopeSpaceId: spaceId,
        scopeSpaceIds: spaceIds,
        withAtomMeta,
      })
      .catch(() => EMPTY_SEARCH_OUTCOME),
    ...spaceIds.map((pid) =>
      kg
        .searchSpace({
          workspaceId,
          spaceId: pid,
          query,
          tags,
          limit,
          principal,
          withAtomMeta,
        })
        .catch(() => EMPTY_SEARCH_OUTCOME)
    ),
  ]);

  return mergeSearchOutcomes([wsResults, ...spaceResults], cap);
}

/** What a widened pass found that the scoped pass had not already served. */
interface WiderRecall {
  /** The atoms to append, deduped and trimmed to the widening's caps. */
  fresh: KnowledgeSearchResult[];
  /** How many candidates the fan-out returned, before dedupe and trimming. */
  candidates: number;
}

/**
 * Run the widened pass for a thin recall: search the caller's Spaces, drop
 * what the scoped pass already served, and trim to the caps.
 *
 * The caller decides whether to call it (the scoped pass served fewer than
 * {@link WIDEN_RECALL_FLOOR}) and renders the result with
 * `appendWiderRecall`, which lives beside the rest of the block renderer.
 */
export async function searchWiderRecall(args: {
  kg: KnowledgeGraphService;
  workspaceId: string;
  query: string;
  spaceIds: readonly string[];
  principal: RecallPrincipal;
  /** The atom ids the scoped pass already served. */
  alreadyServed: readonly string[];
  /** Lowers {@link WIDEN_RECALL_MAX_ATOMS}; see `withinWidenBudget`. */
  maxAtoms?: number;
  withAtomMeta?: boolean;
  /**
   * 3b: the open disputes the scoped pass of this same request already read
   * (`KnowledgeContextResult.openDisputes`): same workspace, same principal,
   * moments apart, so they are reused rather than read again. The scoped map
   * counts the resolved Space and the principal's own Spaces as seen, which is
   * what an access list handed here would count too. Absent when the scoped
   * pass returned before its read, and this pass reads them itself.
   */
  openDisputes?: ReadonlyMap<string, DisputedRule>;
}): Promise<WiderRecall> {
  const outcome = await searchAcrossScope({
    kg: args.kg,
    workspaceId: args.workspaceId,
    query: args.query,
    spaceIds: args.spaceIds,
    principal: args.principal,
    cap: WIDEN_RECALL_MAX_ATOMS * 2,
    withAtomMeta: args.withAtomMeta,
  });

  // Deduped against what the scoped pass already served: an atom in both
  // passes is one fact, and rendering it twice would spend the budget on a
  // repeat and give one fact two ordinals.
  const alreadyServed = new Set(args.alreadyServed);
  const fresh = withinWidenBudget(
    outcome.results.filter((row) => !alreadyServed.has(row.id)),
    args.maxAtoms
  );
  if (fresh.length === 0) return { fresh, candidates: outcome.results.length };
  // A widened rule under an open challenge says so, as
  // the scoped pass's lines do. A failed read marks nothing.
  const disputes =
    args.openDisputes ??
    (await args.kg
      .readOpenDisputes(args.workspaceId, args.principal, args.spaceIds)
      .catch(() => new Map<string, DisputedRule>()));
  return {
    fresh: fresh.map((row) => {
      const disputed = disputes.get(row.id);
      return disputed ? { ...row, disputed } : row;
    }),
    candidates: outcome.results.length,
  };
}

/**
 * The served set's selection scores once `widenedCount` atoms are appended to
 * a scoped pass, or `undefined` when the scoped half carries no usable pairing.
 *
 * UNRANKED, not the widened rows' own BM25 scores. They were ranked by a
 * different pass over a different corpus, so pooling them with the greedy
 * selection's ranks would put two scales in one column, which is precisely
 * the confound `retrieval-rank.ts` was written to remove.
 */
export function withWidenedScores(
  scoped: { atomIds: readonly string[]; selectionScores?: number[] },
  widenedCount: number
): number[] | undefined {
  const baseScores =
    scoped.selectionScores?.length === scoped.atomIds.length
      ? scoped.selectionScores
      : undefined;
  return baseScores
    ? [...baseScores, ...Array.from({ length: widenedCount }, () => UNRANKED)]
    : undefined;
}
