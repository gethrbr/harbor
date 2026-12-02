/**
 * Rules imported without a model are filed as "<section>: <rule>". Two rules of
 * one section are compared on what each says, so a shared heading never makes
 * them one rule restated.
 */

import {
  levenshteinSimilarity,
  normalize,
  withoutSharedTopic,
} from '@/lib/utils/string-similarity';

const score = (a: string, b: string): number => {
  const [mine, theirs] = withoutSharedTopic(a, b);
  return levenshteinSimilarity(normalize(mine), normalize(theirs));
};

describe('withoutSharedTopic', () => {
  it('takes the heading two rules share off both', () => {
    expect(
      withoutSharedTopic('Testing: Run unit tests', 'testing:  Run lint tests')
    ).toEqual(['Run unit tests', 'Run lint tests']);
  });

  it('leaves rules under different headings, or none, as they were', () => {
    const pairs: [string, string][] = [
      ['Testing: Run unit tests', 'Git: Run unit tests'],
      ['Run unit tests', 'Testing: Run unit tests'],
      ['See https://example.com/a', 'See https://example.com/b'],
      ['!!: one', '??: two'],
    ];
    for (const [a, b] of pairs)
      expect(withoutSharedTopic(a, b)).toEqual([a, b]);
  });

  it('keeps two short rules of one section apart', () => {
    const a = 'Code Quality Standards: Never use any type';
    const b = 'Code Quality Standards: Never use var';
    expect(levenshteinSimilarity(normalize(a), normalize(b))).toBeGreaterThan(
      0.75
    );
    expect(score(a, b)).toBeLessThan(0.75);
  });

  it('still finds the same rule restated under one heading', () => {
    expect(
      score(
        'Testing: Run the tests before a push',
        'Testing: run the tests before a push.'
      )
    ).toBe(1);
  });
});
