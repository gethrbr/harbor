import {
  computeFreshness,
  REVERIFY_CADENCE_DAYS,
} from '@/lib/knowledge-freshness';

const NOW = new Date('2026-06-21T00:00:00.000Z');
const daysAgo = (n: number): Date => new Date(NOW.getTime() - n * 86_400_000);

it('a freshly-approved atom (never reviewed) is verified, not nagged', () => {
  const f = computeFreshness(
    { lastReviewedAt: null, createdAt: daysAgo(2) },
    NOW
  );
  expect(f.state).toBe('verified');
  expect(f.explicitlyReviewed).toBe(false);
  // Baseline falls back to createdAt when never explicitly reviewed.
  expect(f.verifiedAt).toBe(daysAgo(2).toISOString());
});

it('flags needs_review once the createdAt baseline exceeds the cadence', () => {
  const f = computeFreshness(
    { lastReviewedAt: null, createdAt: daysAgo(REVERIFY_CADENCE_DAYS + 5) },
    NOW
  );
  expect(f.state).toBe('needs_review');
  expect(f.ageDays).toBe(REVERIFY_CADENCE_DAYS + 5);
});

it('an explicit recent review resets the clock (verified, explicitlyReviewed)', () => {
  const f = computeFreshness(
    {
      lastReviewedAt: daysAgo(3),
      createdAt: daysAgo(400), // old atom, but recently re-verified
    },
    NOW
  );
  expect(f.state).toBe('verified');
  expect(f.explicitlyReviewed).toBe(true);
  expect(f.verifiedAt).toBe(daysAgo(3).toISOString());
});

it('a stale explicit review past the cadence flags needs_review again', () => {
  const f = computeFreshness(
    {
      lastReviewedAt: daysAgo(REVERIFY_CADENCE_DAYS + 1),
      createdAt: daysAgo(500),
    },
    NOW
  );
  expect(f.state).toBe('needs_review');
  expect(f.explicitlyReviewed).toBe(true);
});

it('exposes the cadence in days for the consumer (chip/digest/trust)', () => {
  const f = computeFreshness({ lastReviewedAt: null, createdAt: NOW }, NOW);
  expect(f.cadenceDays).toBe(REVERIFY_CADENCE_DAYS);
});
