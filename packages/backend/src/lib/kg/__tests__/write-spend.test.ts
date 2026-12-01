// The loop number for cost per cited atom.
//
// Each case below, inverted, would show a wrong number: the unit (100×), the
// denominator (a trend that reverses direction), and the two absences that
// must never render as `$0.00`.

import {
  centsToUsd,
  costPerCitedAtomUsd,
  isUnpricedSpendRow,
  WRITE_PATH_OPERATIONS,
} from '@/lib/kg/write-spend';

describe('centsToUsd', () => {
  it('divides by 100: the correction this slice exists for', () => {
    // The real corpus: 47.0335 stored over 30 days. The metric's literal formula reads
    // that as $47.03; the writer means $0.470335.
    expect(centsToUsd(47.0335)).toBeCloseTo(0.470335, 9);
  });

  it('survives a sub-cent call, which is what a Haiku distill costs', () => {
    // `calculateCostPrecise` exists because rounding these to whole cents floors
    // a month of them to zero. The conversion must not reintroduce that.
    expect(centsToUsd(0.0563)).toBeCloseTo(0.000563, 12);
  });
});

describe('costPerCitedAtomUsd', () => {
  it('reads the real 30-day window at cents, not dollars', () => {
    const result = costPerCitedAtomUsd(47.0335, 84);
    expect(result).toBeCloseTo(0.005599, 6);
    expect(result).not.toBeCloseTo(0.5599, 4);
  });

  it('returns null: not $0.00: when nothing was cited', () => {
    // The metric: "A cost with no denominator is the most confidently wrong number this
    // file could produce." Measured on the demo workspace: 21 spend rows, zero
    // citations. The honest answer is `not measured`.
    expect(costPerCitedAtomUsd(3.19, 0)).toBeNull();
  });

  it('returns null rather than negative-or-infinite on a nonsense denominator', () => {
    expect(costPerCitedAtomUsd(10, -1)).toBeNull();
  });

  it('is $0.00 only when the window genuinely bought nothing', () => {
    // Zero spend WITH a denominator is a real measurement: a week where the
    // corpus was cited and no write-path call was made really did cost nothing.
    expect(costPerCitedAtomUsd(0, 12)).toBe(0);
  });

  it('the two denominators disagree about the DIRECTION of the trend', () => {
    const w1 = costPerCitedAtomUsd(9.7861, 37)!;
    const w2 = costPerCitedAtomUsd(18.4826, 60)!;
    expect(w2).toBeGreaterThan(w1); // per distinct atom: 16% DEARER

    const w1Occurrences = centsToUsd(9.7861) / 79;
    const w2Occurrences = centsToUsd(18.4826) / 217;
    expect(w2Occurrences).toBeLessThan(w1Occurrences); // per occurrence: 31% CHEAPER
  });
});

describe('isUnpricedSpendRow', () => {
  it('real tokens with no price is a fossil, not a free call', () => {
    // 26 of 331 rows on the dev corpus, all dated before `calculateCostPrecise`.
    expect(isUnpricedSpendRow({ cost: 0, totalTokens: 563 })).toBe(true);
    expect(isUnpricedSpendRow({ cost: null, totalTokens: 563 })).toBe(true);
  });

  it('no tokens and no price is correctly priced: nothing was bought', () => {
    expect(isUnpricedSpendRow({ cost: 0, totalTokens: 0 })).toBe(false);
  });

  it('a priced row is priced, however small', () => {
    expect(isUnpricedSpendRow({ cost: 0.0563, totalTokens: 563 })).toBe(false);
  });
});

describe('WRITE_PATH_OPERATIONS', () => {
  it('excludes the read paths, which are 10× the spend', () => {
    // `agent_completion` alone is 462.67¢ against the write path's 47.03¢.
    // The metric: "It is not inference cost per turn and it must never be added to one."
    expect(WRITE_PATH_OPERATIONS).not.toContain('agent_completion');
    expect(WRITE_PATH_OPERATIONS).not.toContain('context_ask');
    expect(WRITE_PATH_OPERATIONS).not.toContain('gmail_draft');
  });

  it('excludes the dashboard render split out of `intelligence`', () => {
    expect(WRITE_PATH_OPERATIONS).not.toContain('dashboard_insight');
    expect(WRITE_PATH_OPERATIONS).toContain('intelligence');
  });

  it('is the write-path labels and nothing else', () => {
    expect([...WRITE_PATH_OPERATIONS].sort()).toEqual([
      'conflict_merge',
      'connector_distill',
      'contradiction',
      'intelligence',
    ]);
  });
});
