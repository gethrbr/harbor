import { isRestatement } from '@/lib/kg/capture-restatement';
import { findBestMatch } from '@/lib/utils/string-similarity';

/** The threshold the guard actually runs at, `KG_LIMITS.CAPTURE_DEDUPE_SIMILARITY`. */
const THRESHOLD = 0.85;

describe('isRestatement', () => {
  it.each([
    // [live rule, new capture, measured similarity on master]
    [
      'Always run prisma migrate dev before committing a schema change',
      'Never run prisma migrate dev before committing a schema change',
      0.927,
    ],
    [
      'The API gateway timeout is 30 seconds and cannot be raised per route',
      'The API gateway timeout is 60 seconds and cannot be raised per route',
      0.989,
    ],
    [
      'Deploys to production happen from the main branch only',
      'Deploys to production happen from the release branch only',
      0.895,
    ],
  ])('changes the rule, so it must not be swallowed: %s', (live, capture) => {
    // The character gate DOES match these. That is the point: the similarity
    // guard alone would reinforce the rule this capture contradicts.
    expect(
      findBestMatch(capture, [{ id: 'a1', body: live }], THRESHOLD)
    ).not.toBeNull();
    expect(isRestatement(live, capture)).toBe(false);
  });

  it('refuses a reordering of the same words', () => {
    // Identical token multisets, opposite meanings. Any set-based test reads
    // this pair as a restatement, and it is how a repo switches package manager.
    expect(isRestatement('Use pnpm, not npm', 'Use npm, not pnpm')).toBe(false);
  });

  it.each([
    [
      'a number changed',
      'Retry 3 times before failing',
      'Retry 5 times before failing',
    ],
    [
      'a modal changed',
      'Migrations must be reviewed',
      'Migrations should be reviewed',
    ],
    [
      'a quantifier changed',
      'All PRs need two approvals',
      'Some PRs need two approvals',
    ],
    [
      'a noun changed',
      'Deploy from the main branch',
      'Deploy from the release branch',
    ],
    [
      'a negation appeared',
      'Run the seed script first',
      'Do not run the seed script first',
    ],
  ])('refuses when %s', (_why, live, capture) => {
    expect(isRestatement(live, capture)).toBe(false);
  });

  it.each([
    [
      'a dropped article',
      'Always run the linter before committing',
      'Always run linter before committing',
    ],
    [
      'an inflection',
      'Always run the linter before committing',
      'Always run the linter before commit',
    ],
    ['a pronoun', 'We squash-merge every PR', 'Squash-merge every PR'],
  ])('accepts %s as a restatement', (_why, live, capture) => {
    expect(isRestatement(live, capture)).toBe(true);
  });

  it('refuses an empty body on either side', () => {
    expect(isRestatement('', 'Always run the linter')).toBe(false);
    expect(isRestatement('Always run the linter', '   ')).toBe(false);
  });
});
