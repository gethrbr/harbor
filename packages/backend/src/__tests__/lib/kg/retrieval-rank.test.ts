import {
  UNRANKED,
  deriveRetrievalRanks,
  retrievalRankOf,
} from '@/lib/kg/retrieval-rank';

describe('deriveRetrievalRanks', () => {
  it('gives the atom AFTER an always-on prefix rank 0, not rank 1', () => {
    // The shape `buildContextForRun` actually emits:
    // `[...alwaysOnAtoms.map(() => -1), ...selectedScores]`.
    const ranks = deriveRetrievalRanks([-1, 0.91, 0.44, 0.2], 4);

    expect(ranks).toEqual([UNRANKED, 0, 1, 2]);
    // Said as the confound, so a regression reads as the sentence it breaks:
    expect(ranks[1]).toBe(0);
  });

  it('ranks from 0 when there is no always-on atom at all', () => {
    expect(deriveRetrievalRanks([0.9, 0.5], 2)).toEqual([0, 1]);
  });

  it('does not let a force-include consume a rank, wherever it sits', () => {
    // Defensive: today the sentinels are a prefix. If selection ever emits one
    // mid-array, the ranks must still count only what was ranked.
    expect(deriveRetrievalRanks([0.9, -1, 0.5], 3)).toEqual([0, UNRANKED, 1]);
  });

  it('returns [] rather than a guess when the score array is missing', () => {
    expect(deriveRetrievalRanks(undefined, 3)).toEqual([]);
  });

  it('returns [] rather than a guess on a length mismatch', () => {
    expect(deriveRetrievalRanks([0.9, 0.5], 3)).toEqual([]);
    expect(deriveRetrievalRanks([0.9, 0.5, 0.1, 0.05], 3)).toEqual([]);
  });

  it('handles the empty bundle without inventing a row', () => {
    expect(deriveRetrievalRanks([], 0)).toEqual([]);
  });
});

describe('retrievalRankOf', () => {
  it('reads a stored rank', () => {
    expect(retrievalRankOf([UNRANKED, 0, 1], 1)).toBe(0);
    expect(retrievalRankOf([UNRANKED, 0, 1], 2)).toBe(1);
  });

  it('is null for an always-on atom: never 0', () => {
    // 0 is a real rank. Collapsing "never ranked" onto it is the confound.
    expect(retrievalRankOf([UNRANKED, 0], 0)).toBeNull();
  });

  it('is null for a row written before the column existed', () => {
    expect(retrievalRankOf([], 0)).toBeNull();
    expect(retrievalRankOf(undefined, 0)).toBeNull();
  });

  it('is null out of range rather than throwing or wrapping', () => {
    expect(retrievalRankOf([0, 1], 2)).toBeNull();
    expect(retrievalRankOf([0, 1], -1)).toBeNull();
  });
});
