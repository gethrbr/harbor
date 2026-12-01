/**
 * Graph adjacency and 1-hop expansion.
 *
 * The typed edges computed at capture live on every atom (`ManifestEntry.edges`).
 * These pure helpers turn the in-memory atom set into a walkable graph so
 * `buildContextForRun` can follow an edge from a strong BM25 seed to an atom
 * that is the answer yet shares no query keywords (unreachable by lexical
 * retrieval alone).
 *
 * Everything here is pure and side-effect-free. Scoring that depends on the
 * service-local outcome ledger (`rankingConfidence`) is injected as the
 * `neighborQuality` callback rather than imported, keeping this module free of
 * service internals.
 *
 * Keyspace: `ManifestEntry.id` and `Edge.targetId` are the same `ka_*` keyspace
 * (`ka_conv_` / `ka_run_` / `ka_doc_` / ...), so no atom-key bridging is needed.
 * External edge targets (`pr:` / `figma:`) are not walkable atoms and are
 * excluded.
 */

import {
  EDGE_BONUS_WEIGHTS,
  type Edge,
  type EdgeType,
  type ManifestEntry,
} from '@/lib/types/knowledge-graph';

/** An external (non-atom) edge target that cannot be traversed further. */
function isExternalTarget(targetId: string): boolean {
  return targetId.startsWith('pr:') || targetId.startsWith('figma:');
}

const MAX_EDGE_BONUS = Math.max(...Object.values(EDGE_BONUS_WEIGHTS));

/**
 * How much a given edge kind should propagate a seed's score to a neighbor,
 * normalized to [0, 1] against the strongest edge kind. Reuses the already-tuned
 * `EDGE_BONUS_WEIGHTS` table so a causal link (`resolved`/`parent-of` → 1.0)
 * pulls hard while a weak one (`tag-overlap`/`related-to` → ~0.4) barely does.
 *
 * An edge kind absent from the table returns 0, meaning do not traverse.
 * Densify/seed passes stamp a generic `related` edge (weight 1.0, promiscuous,
 * not a canonical `EdgeType`) that would dominate expansion and drag in
 * tangential atoms. Only edges we actually model carry meaning worth walking.
 */
export function edgeTraversalWeight(type: string): number {
  const bonus = (EDGE_BONUS_WEIGHTS as Record<string, number>)[type];
  return bonus === undefined ? 0 : bonus / MAX_EDGE_BONUS;
}

/**
 * Edge kinds expansion is allowed to walk: an explicit allow-list of edges that
 * assert a relationship, as opposed to ones that merely observe a resemblance.
 *
 * Why an allow-list: `knowledge-graph.service.ts` stamps a `related-to` edge
 * between every pair of chunks of one ingested document, so an N-chunk document
 * is a complete graph. Walking those edges would inject the whole file from one
 * matching chunk, unranked. `related-to` is a canonical `EdgeType` with a
 * weight, so `edgeTraversalWeight` alone does not block it, and a deny-list
 * would make every future `EdgeType` walkable by default. This fails closed
 * instead: a new edge kind is inert for expansion until someone adds it here.
 *
 * The boundary is assertion versus resemblance. `resolved` says this atom fixed
 * that one; `tag-overlap` says the two share a word. Only the first is a reason
 * to put an atom in front of a user who did not ask for it.
 */
export const EXPANSION_TRAVERSABLE_EDGE_TYPES: ReadonlySet<string> = new Set([
  // Structural: one atom contains, precedes or blocks the other.
  'parent-of',
  'child-of',
  'blocks',
  'blocked-by',
  // Causal: one atom resolved, applied to, or spawned the other.
  'resolved',
  'applied-to',
  'applied-in',
  'spawned-by',
  // Documentary: an explicit "this is written up over there".
  'documented-in',
  'documents',
]);

/**
 * How much a seed's score propagates to a neighbour during expansion. Zero for
 * any kind outside the allow-list above.
 *
 * Separate from `edgeTraversalWeight`, which the graph bonus uses to re-weight
 * atoms lexical retrieval already returned. Re-ranking something that cleared
 * the floor is not the same act as walking to something that never faced it.
 * One weight table, two uses, and only the walk is narrowed.
 */
export function expansionEdgeWeight(type: string): number {
  if (!EXPANSION_TRAVERSABLE_EDGE_TYPES.has(type)) return 0;
  return edgeTraversalWeight(type);
}

/** In-memory walkable view of a set of atoms. */
interface Adjacency {
  /** Atom lookup by id. Only in-scope atoms - never external targets. */
  byId: Map<string, ManifestEntry>;
  /**
   * Undirected adjacency. `adj.get(id)` yields one `Edge` per distinct neighbor
   * (the most traversable edge is kept on collision, see `edgeTraversalWeight`, so
   * a typed causal link beats a generic `related` one to the same neighbor),
   * each edge's `targetId` being the NEIGHBOR's id - uniform whether the
   * original edge was out- or in-bound.
   */
  adj: Map<string, Edge[]>;
  /** Distinct-neighbor count per atom (for hub-damping + future god-nodes). */
  degree: Map<string, number>;
}

/**
 * Build an undirected in-memory adjacency from atoms already loaded in memory.
 * O(atoms × edges-per-atom) - no DB, no migration. Edges are treated as
 * undirected (A→B implies B→A) so traversal reaches a fact regardless of which
 * side recorded the link. External and out-of-scope targets are dropped.
 */
export function buildAdjacency(atoms: readonly ManifestEntry[]): Adjacency {
  const byId = new Map<string, ManifestEntry>(atoms.map((a) => [a.id, a]));
  // id -> (neighborId -> strongest edge to that neighbor)
  const neighbors = new Map<string, Map<string, Edge>>();

  const link = (from: string, to: string, edge: Edge): void => {
    let m = neighbors.get(from);
    if (!m) {
      m = new Map<string, Edge>();
      neighbors.set(from, m);
    }
    const existing = m.get(to);
    // Keep the most-traversable edge to each neighbor (typed causal beats a
    // generic `related`); tiebreak on raw weight.
    if (existing) {
      const tw = edgeTraversalWeight(edge.type);
      const ew = edgeTraversalWeight(existing.type);
      if (tw < ew || (tw === ew && edge.weight <= existing.weight)) return;
    }
    m.set(to, edge);
  };

  for (const atom of atoms) {
    for (const edge of atom.edges ?? []) {
      if (isExternalTarget(edge.targetId)) continue;
      if (!byId.has(edge.targetId)) continue; // out-of-scope / dangling target
      if (edge.targetId === atom.id) continue; // self-loop
      link(atom.id, edge.targetId, edge);
      // Synthesize the reverse edge so traversal is bidirectional; the neighbor
      // sees this atom as its target.
      link(edge.targetId, atom.id, { ...edge, targetId: atom.id });
    }
  }

  const adj = new Map<string, Edge[]>();
  const degree = new Map<string, number>();
  for (const [id, m] of neighbors) {
    adj.set(id, [...m.values()]);
    degree.set(id, m.size);
  }
  return { byId, adj, degree };
}

/**
 * Hub-damping threshold: a node whose degree reaches this is a "god node" whose
 * neighborhood we must not dump. `max(floor, p99(degree))` - the floor governs
 * small graphs (where p99 is tiny), p99 governs large ones. Mirrors Graphify's
 * `hub_threshold = max(50, p99)`.
 */
export function computeHubThreshold(
  degree: Map<string, number>,
  floor: number
): number {
  if (degree.size === 0) return floor;
  const sorted = [...degree.values()].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99));
  return Math.max(floor, sorted[idx]);
}

/** A candidate surfaced purely by graph traversal (no lexical match). */
interface ExpansionCandidate {
  entry: ManifestEntry;
  /** Discounted score, strictly below the seed it was reached from. */
  score: number;
  /** Which seed pulled it in (best justification, for logging/debug). */
  viaSeedId: string;
  /** The edge kind traversed to reach it. */
  edgeType: EdgeType;
}

/**
 * Follow edges 1 hop from lexical seeds to surface edge-reachable atoms.
 *
 * Precision guards, all here so the caller stays thin:
 *  - a seed that is itself a hub is not expanded through (no god-node dump);
 *  - atoms already in the candidate pool (`excludeIds`) are skipped;
 *  - `isEligible` drops reverted and low-confidence atoms;
 *  - only asserted edges are walked (`expansionEdgeWeight`): a resemblance is
 *    not a reason to inject, so generic `related` and unknown kinds are skipped;
 *  - each neighbor scores
 *    `seedScore * decay * edgeTraversalWeight(type) * edge.weight * neighborQuality`,
 *    so it sits strictly below its seed, a causal edge outpulls a weak one, and
 *    the neighbor's own earned trust (via `neighborQuality`) still gates it:
 *    expansion widens the funnel; the outcome ledger still governs what survives;
 *  - a neighbor reachable from several seeds keeps its max score, never a sum
 *    (which would inflate well-connected atoms);
 *  - a single seed contributes at most `maxPerSeed` neighbors, so one marginal
 *    match cannot turn into a bundle.
 */
export function expandFromSeeds(params: {
  seeds: ReadonlyArray<{ id: string; score: number }>;
  graph: Adjacency;
  hubThreshold: number;
  excludeIds: ReadonlySet<string>;
  decay: number;
  neighborQuality: (entry: ManifestEntry) => number;
  isEligible?: (entry: ManifestEntry) => boolean;
  /** Max neighbors one seed may contribute. Omitted means unbounded. */
  maxPerSeed?: number;
}): ExpansionCandidate[] {
  const { seeds, graph, hubThreshold, excludeIds, decay, neighborQuality } =
    params;
  const isEligible = params.isEligible ?? (() => true);
  const maxPerSeed =
    params.maxPerSeed !== undefined && params.maxPerSeed >= 0
      ? params.maxPerSeed
      : Number.POSITIVE_INFINITY;
  const best = new Map<string, ExpansionCandidate>();

  for (const seed of seeds) {
    // God-node guard: don't expand through a hub seed.
    if ((graph.degree.get(seed.id) ?? 0) >= hubThreshold) continue;
    // Score this seed's whole neighborhood first, then keep only its strongest
    // `maxPerSeed`. Capping after scoring rather than during the walk makes the
    // cap a quality bound instead of an adjacency-order accident.
    const fromThisSeed: ExpansionCandidate[] = [];
    for (const edge of graph.adj.get(seed.id) ?? []) {
      const neighborId = edge.targetId;
      if (excludeIds.has(neighborId)) continue;
      const entry = graph.byId.get(neighborId);
      if (!entry || !isEligible(entry)) continue;
      const typeWeight = expansionEdgeWeight(edge.type);
      if (typeWeight <= 0) continue; // only walk edges that assert a relationship
      const score =
        seed.score * decay * typeWeight * edge.weight * neighborQuality(entry);
      if (score <= 0) continue;
      fromThisSeed.push({
        entry,
        score,
        viaSeedId: seed.id,
        edgeType: edge.type,
      });
    }
    fromThisSeed.sort((a, b) => b.score - a.score);
    for (const cand of fromThisSeed.slice(0, maxPerSeed)) {
      const prev = best.get(cand.entry.id);
      if (!prev || cand.score > prev.score) best.set(cand.entry.id, cand);
    }
  }

  return [...best.values()];
}
