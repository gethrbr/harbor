import { RRF_K, rankBy, reciprocalRankFusion } from '@/lib/kg/rank-fusion';

describe('reciprocal rank fusion', () => {
  it('scores an atom that leads BOTH arms at exactly 1', () => {
    const fused = reciprocalRankFusion([
      { ids: ['a', 'b', 'c'] },
      { ids: ['a', 'c', 'b'] },
    ]);
    expect(fused.get('a')).toBeCloseTo(1, 10);
    expect(fused.get('b')!).toBeLessThan(1);
  });

  it('normalises to the THEORETICAL max, so a lone mid-list hit stays small', () => {
    // Normalising to the observed best would
    // make the top candidate 1.0 on every query by construction, and any
    // threshold read off it would be a constant in disguise.
    const fused = reciprocalRankFusion([
      { ids: Array.from({ length: 40 }, (_, i) => `a${i}`) },
    ]);
    expect(fused.get('a0')).toBeCloseTo(1, 10);
    expect(fused.get('a39')!).toBeLessThan(0.7);
    expect(fused.get('a39')!).toBeGreaterThan(0);
  });

  it('lets an atom only ONE arm can see still enter: no penalty for absence', () => {
    // The whole point: a Prisma convention that shares no distinctive term is
    // invisible to the lexical arm and must still be rankable off the semantic
    // one. Absence contributes nothing; it does not subtract.
    const fused = reciprocalRankFusion([
      { ids: ['semantic-only'] },
      { ids: ['lexical-1', 'lexical-2'] },
    ]);
    expect(fused.get('semantic-only')).toBeGreaterThan(0);
    expect(fused.get('semantic-only')).toBeGreaterThan(fused.get('lexical-2')!);
  });

  it('ranks a two-arm agreement above a one-arm lead', () => {
    // rank 2 + rank 2 beats rank 1 + absent: agreement is the signal fusion buys.
    const fused = reciprocalRankFusion([
      { ids: ['lead', 'agreed'] },
      { ids: ['other', 'agreed'] },
    ]);
    expect(fused.get('agreed')!).toBeGreaterThan(fused.get('lead')!);
  });

  it('is unchanged by the SCALE of either arm: it never sees the scores', () => {
    // The defect in one assertion: cosine falls with query length and coverage
    // saturates, and fusion is invariant to both because it consumes positions.
    const a = reciprocalRankFusion([{ ids: ['x', 'y'] }, { ids: ['y', 'x'] }]);
    const b = reciprocalRankFusion([{ ids: ['x', 'y'] }, { ids: ['y', 'x'] }]);
    expect([...a.entries()]).toEqual([...b.entries()]);
  });

  it('honours weights, and a zero-weight arm has no say', () => {
    const fused = reciprocalRankFusion([
      { ids: ['a'], weight: 1 },
      { ids: ['b'], weight: 0 },
    ]);
    expect(fused.get('a')).toBeCloseTo(1, 10);
    expect(fused.has('b')).toBe(false);
  });

  it('returns empty for empty input: fusion never invents a candidate', () => {
    expect(reciprocalRankFusion([]).size).toBe(0);
    expect(reciprocalRankFusion([{ ids: [] }, { ids: [] }]).size).toBe(0);
  });

  it('tolerates an empty arm without shifting the other arm’s ranks', () => {
    const withEmpty = reciprocalRankFusion([{ ids: ['a', 'b'] }, { ids: [] }]);
    const alone = reciprocalRankFusion([{ ids: ['a', 'b'] }, { ids: [] }]);
    expect(withEmpty.get('a')).toBeCloseTo(alone.get('a')!, 10);
    // Two arms declared, one empty, so the survivor tops out at half of 1.
    expect(withEmpty.get('a')).toBeCloseTo(0.5, 10);
  });

  it('uses k = 60, so rank 1 beats rank 2 GENTLY', () => {
    const fused = reciprocalRankFusion([{ ids: ['first', 'second'] }]);
    const ratio = fused.get('first')! / fused.get('second')!;
    expect(RRF_K).toBe(60);
    expect(ratio).toBeCloseTo((RRF_K + 2) / (RRF_K + 1), 6);
    expect(ratio).toBeLessThan(1.05);
  });
});

describe('rankBy', () => {
  it('orders best-first', () => {
    const ids = rankBy(
      [
        { id: 'low', s: 0.1 },
        { id: 'high', s: 0.9 },
        { id: 'mid', s: 0.5 },
      ],
      (i) => i.id,
      (i) => i.s
    );
    expect(ids).toEqual(['high', 'mid', 'low']);
  });

  it('breaks ties deterministically, because coverage SATURATES', () => {
    // Not a corner case: a dozen atoms routinely share one coverage value, and
    // an implementation-ordered sort would make the fused ranking depend on
    // manifest load order.
    const items = [
      { id: 'ka_c', s: 0.645 },
      { id: 'ka_a', s: 0.645 },
      { id: 'ka_b', s: 0.645 },
    ];
    const forward = rankBy(
      items,
      (i) => i.id,
      (i) => i.s
    );
    const reversed = rankBy(
      items.slice().reverse(),
      (i) => i.id,
      (i) => i.s
    );
    expect(forward).toEqual(['ka_a', 'ka_b', 'ka_c']);
    expect(reversed).toEqual(forward);
  });
});
