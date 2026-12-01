const findManyConvention = jest.fn();

const prismaMock = {
  convention: { findMany: findManyConvention },
};

jest.mock('@/lib/utils/db', () => ({ prisma: prismaMock }));
jest.mock('@/services/service-registry', () => ({ serviceRegistry: {} }));
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { ConventionCategory, ConventionStatus } from '@prisma/client';

import {
  levenshteinSimilarity,
  normalize,
} from '@/lib/utils/string-similarity';
import { RecommendationService } from '@/services/recommendation.service';

const WS = 'ws_1';

/** Mirrors the service-private constant. If that moves, this must fail. */
const SIMILARITY_THRESHOLD = 0.8;

/** The reference predicate, written out directly. */
function oracleMatches(challenger: string, candidate: string): boolean {
  return (
    levenshteinSimilarity(normalize(challenger), normalize(candidate)) >=
    SIMILARITY_THRESHOLD
  );
}

function conventionRow(id: string, body: string): Record<string, unknown> {
  return {
    id,
    body,
    workspaceId: WS,
    category: ConventionCategory.OTHER,
    status: ConventionStatus.ACTIVE,
    recommendationId: null,
  };
}

/**
 * Deterministic PRNG. `Math.random()` in a test that compares two
 * implementations would make a disagreement unreproducible from the failure
 * output, which is the one thing this test must never be.
 */
function makeRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

const ALPHABET = 'abcdefghij klmnop0123';

function mutate(source: string, edits: number, rand: () => number): string {
  let out = source;
  for (let i = 0; i < edits; i++) {
    const at = Math.floor(rand() * out.length);
    const roll = rand();
    if (roll < 0.34) {
      out = out.slice(0, at) + out.slice(at + 1); // delete
    } else if (roll < 0.67) {
      const ch = ALPHABET[Math.floor(rand() * ALPHABET.length)]!;
      out = out.slice(0, at) + ch + out.slice(at); // insert
    } else {
      const ch = ALPHABET[Math.floor(rand() * ALPHABET.length)]!;
      out = out.slice(0, at) + ch + out.slice(at + 1); // substitute
    }
  }
  return out;
}

async function contradictionsFor(
  challengerBody: string,
  pool: ReadonlyArray<{ id: string; body: string }>
): Promise<string[]> {
  findManyConvention.mockResolvedValue(
    pool.map((p) => conventionRow(p.id, p.body))
  );
  const result =
    await new RecommendationService().findContradictingActiveConventions({
      workspaceId: WS,
      category: ConventionCategory.OTHER,
      body: challengerBody,
    });
  return result.map((c) => c.id);
}

describe('findContradictingActiveConventions: similarity equivalence', () => {
  beforeEach(() => jest.clearAllMocks());

  it('agrees with the exact scorer on every generated pair', async () => {
    const rand = makeRandom(20260829);
    const challenger =
      'always run the database migration before deploying the backend service';

    const pool: Array<{ id: string; body: string }> = [];
    for (let i = 0; i < 600; i++) {
      pool.push({
        id: `conv_${i}`,
        body: mutate(challenger, i % 30, rand),
      });
    }

    const expected = pool
      .filter((p) => oracleMatches(challenger, p.body))
      .map((p) => p.id);

    // A pool that landed entirely on one side of the floor would pass this test
    // while proving nothing about the boundary.
    expect(expected.length).toBeGreaterThan(20);
    expect(expected.length).toBeLessThan(pool.length - 20);

    await expect(contradictionsFor(challenger, pool)).resolves.toEqual(
      expected
    );
  });

  it('admits a pair sitting exactly on the threshold, and rejects the next one out', async () => {
    // 10 chars, so a distance of 2 is similarity 0.8 exactly (admitted, `>=`)
    // and a distance of 3 is 0.7 (rejected). This is the case where flooring
    // `(1 - 0.8) * 10` without the epsilon returns 1 and wrongly drops the pair.
    const challenger = 'abcdefghij';
    const pool = [
      { id: 'exact', body: 'abcdefghij' },
      { id: 'distance_2', body: 'abcdefgh' },
      { id: 'distance_3', body: 'abcdefg' },
    ];

    expect(oracleMatches(challenger, 'abcdefgh')).toBe(true);
    expect(oracleMatches(challenger, 'abcdefg')).toBe(false);

    await expect(contradictionsFor(challenger, pool)).resolves.toEqual([
      'exact',
      'distance_2',
    ]);
  });

  it('still excludes rows linked to the recommendation being approved', async () => {
    findManyConvention.mockResolvedValue([
      { ...conventionRow('self', 'identical body'), recommendationId: 'rec_1' },
      {
        ...conventionRow('other', 'identical body'),
        recommendationId: 'rec_2',
      },
    ]);

    const result =
      await new RecommendationService().findContradictingActiveConventions({
        workspaceId: WS,
        category: ConventionCategory.OTHER,
        body: 'identical body',
        excludeRecommendationId: 'rec_1',
      });

    expect(result.map((c) => c.id)).toEqual(['other']);
  });
});
