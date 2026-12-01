/**
 * What the inspector counts - atoms and linked nodes, kept apart.
 *
 * `KgGraphView` draws atoms plus `virtualNodes` synthesised from `pr:` /
 * `figma:` edge targets. A virtual node is a thing an atom points at (no body,
 * confidence or cluster), so the panel counts atoms and linked nodes
 * separately rather than presenting a pull request as a kind of knowledge.
 *
 * Pure, and here rather than inline in the view, because these are the numbers
 * a reader trusts and so they get tests (`graph-tally.test.ts`).
 */

/** The shape both helpers need. `atom: null` marks a synthesised node. */
interface TallyNode<K extends string> {
  id: string;
  nodeType: K;
  atom: unknown;
}

export interface NodeTally<K extends string> {
  /** Kinds of atom actually stored in the manifest, commonest first. */
  atomKindCounts: [K, number][];
  /** Kinds of node synthesised from an edge target, commonest first. */
  linkedKindCounts: [K, number][];
  /** How many of `nodes` are real atoms - the number the panel calls "Atoms". */
  atomNodeCount: number;
}

export function tallyNodeKinds<K extends string>(
  nodes: readonly TallyNode<K>[],
): NodeTally<K> {
  const atomKinds = new Map<K, number>();
  const linkedKinds = new Map<K, number>();
  let atomNodeCount = 0;

  for (const node of nodes) {
    const bucket = node.atom ? atomKinds : linkedKinds;
    if (node.atom) atomNodeCount += 1;
    bucket.set(node.nodeType, (bucket.get(node.nodeType) ?? 0) + 1);
  }

  // Ties broken by kind name so the legend order is stable across renders -
  // a list that reshuffles when two kinds are level reads as a bug.
  const byCountDesc = (a: [K, number], b: [K, number]) =>
    b[1] - a[1] || (a[0] < b[0] ? -1 : 1);

  return {
    atomKindCounts: [...atomKinds.entries()].sort(byCountDesc),
    linkedKindCounts: [...linkedKinds.entries()].sort(byCountDesc),
    atomNodeCount,
  };
}

/**
 * The Louvain communities with at least one atom on screen.
 *
 * `brainMap.clusterCount` is a whole-workspace figure, so it cannot sit beside
 * counts that respond to the kind lens. This counts only the clusters that
 * have an atom on screen.
 *
 * `-1` is absence, not community zero: the backend writes
 * `nodeCommunity[id] = analysis.community.get(id) ?? -1`, so an atom connected
 * to nothing lands on `-1` and is not a cluster of its own. Over an unfiltered
 * graph this equals `clusterCount`.
 */
export function visibleCommunities(
  nodes: readonly TallyNode<string>[],
  nodeCommunity: Record<string, number>,
): Set<number> {
  const seen = new Set<number>();
  for (const node of nodes) {
    if (!node.atom) continue;
    if (hasCommunity(node.id, nodeCommunity)) {
      seen.add(nodeCommunity[node.id]);
    }
  }
  return seen;
}

/** One definition of "this atom is in a cluster", incl. the `-1` sentinel. */
function hasCommunity(
  id: string,
  nodeCommunity: Record<string, number>,
): boolean {
  const community = nodeCommunity[id];
  return community !== undefined && community !== -1;
}
