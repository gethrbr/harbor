import { analyzeBrain } from '@/lib/kg/brain-map';
import type {
  Edge,
  EdgeType,
  ManifestEntry,
} from '@/lib/types/knowledge-graph';

function edge(targetId: string, type: EdgeType, weight: number): Edge {
  return { targetId, type, weight, createdAt: '2026-01-01T00:00:00.000Z' };
}

function atom(id: string, edges: Edge[]): ManifestEntry {
  return { id, edges } as unknown as ManifestEntry;
}

/**
 * Two strongly-linked triangles (A: a1/a2/a3, B: b1/b2/b3) bridged by a single
 * weak cross edge a3↔b1, plus an isolated z1 reachable only by an INERT generic
 * `related` edge (not a modeled EdgeType → edgeTraversalWeight 0).
 */
function twoTriangleFixture(): ManifestEntry[] {
  return [
    atom('a1', [
      edge('a2', 'parent-of', 1),
      edge('a3', 'parent-of', 1),
      // Inert: 'related' is not in EDGE_BONUS_WEIGHTS → traversal weight 0.
      edge('z1', 'related' as EdgeType, 1),
    ]),
    atom('a2', [edge('a3', 'parent-of', 1)]),
    atom('a3', [edge('b1', 'related-to', 0.5)]), // the bridge
    atom('b1', [edge('b2', 'parent-of', 1), edge('b3', 'parent-of', 1)]),
    atom('b2', [edge('b3', 'parent-of', 1)]),
    atom('b3', []),
    atom('z1', []),
  ];
}

describe('analyzeBrain (pure whole-brain analysis)', () => {
  it('splits the two triangles into two clusters and finds the bridge as a surprise', () => {
    const result = analyzeBrain(twoTriangleFixture());

    // Two real clusters (size ≥ 2), each the 3-node triangle.
    expect(result.clusterCount).toBe(2);
    expect(result.clusters).toHaveLength(2);
    expect(result.clusters.map((c) => c.size).sort()).toEqual([3, 3]);

    // Same community within a triangle, different across.
    expect(result.community.get('a1')).toBe(result.community.get('a3'));
    expect(result.community.get('b1')).toBe(result.community.get('b3'));
    expect(result.community.get('a1')).not.toBe(result.community.get('b1'));

    // The single cross-cluster edge is the surprise.
    expect(result.surprises).toHaveLength(1);
    const surprise = result.surprises[0];
    expect(new Set([surprise.aId, surprise.bId])).toEqual(
      new Set(['a3', 'b1'])
    );
    expect(surprise.edgeType).toBe('related-to');
  });

  it('ranks god-nodes by meaningful degree (the two bridge endpoints are top)', () => {
    const result = analyzeBrain(twoTriangleFixture());
    // a3 (a1,a2,b1) and b1 (b2,b3,a3) each have degree 3; the rest have 2.
    expect(result.degree.get('a3')).toBe(3);
    expect(result.degree.get('b1')).toBe(3);
    expect(result.hubIds.slice(0, 2).sort()).toEqual(['a3', 'b1']);
  });

  it('excludes inert generic edges so an only-generically-linked atom stays isolated', () => {
    const result = analyzeBrain(twoTriangleFixture());
    // z1 is reachable only by an inert `related` edge → degree 0, not a hub.
    expect(result.degree.get('z1')).toBe(0);
    expect(result.hubIds).not.toContain('z1');
    // The 6 triangle edges + 1 bridge = 7 meaningful edges; the inert one is gone.
    expect(result.totalEdges).toBe(7);
  });

  it('returns an empty map when no atom carries a meaningful edge', () => {
    const result = analyzeBrain([
      atom('x', [edge('y', 'related' as EdgeType, 1)]),
      atom('y', []),
    ]);
    expect(result.totalEdges).toBe(0);
    expect(result.clusterCount).toBe(0);
    expect(result.clusters).toEqual([]);
    expect(result.hubIds).toEqual([]);
    expect(result.surprises).toEqual([]);
  });

  it('is deterministic: identical community assignment across runs', () => {
    const fixture = twoTriangleFixture();
    const a = analyzeBrain(fixture);
    const b = analyzeBrain(fixture);
    const dump = (r: ReturnType<typeof analyzeBrain>) =>
      JSON.stringify([...r.community.entries()].sort());
    expect(dump(a)).toBe(dump(b));
    expect(a.hubIds).toEqual(b.hubIds);
    expect(a.clusters).toEqual(b.clusters);
  });
});
